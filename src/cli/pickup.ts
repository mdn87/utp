// Local, opt-in notification of a saved answer. The poller is not the
// requesting agent. It never waits for a grant or acts on an answer.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResumeCardPacket } from "../core/engine.js";
import { EXIT, type OpResult } from "../core/types.js";
import { call, CliError, currentSession, utpHome } from "./client.js";
import { admitPoll, queueThroughParent } from "./poll-admission.js";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const projectId = /^prj-[0-9a-f]{12}$/;
const reviewId = /^V-\d{8}-[0-9a-f]{8}$/;
const reference = /^R-\d{8}-[0-9a-f]{8}@[1-9]\d*$/;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const root = () => path.join(utpHome(), "pickup");
const flag = () => path.join(root(), "enabled");

function active(): string | undefined {
  if (!existsSync(flag())) return undefined;
  const generation = readFileSync(flag(), "utf8");
  if (!uuid.test(generation)) throw new CliError(EXIT.OTHER, "Invalid pickup configuration.");
  return path.join(root(), generation);
}

// An exclusive create is the durable boundary before the non-repeatable queue
// call. Never retry an ambiguous submission (including process death).
function create(file: string, data: string): boolean {
  try {
    writeFileSync(file, data, { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

interface Watch { project: string; session: string; review: string; refs: string[] }
function valid(w: Watch): boolean {
  return typeof w?.project === "string" && projectId.test(w.project)
    && typeof w.session === "string" && uuid.test(w.session)
    && typeof w.review === "string" && reviewId.test(w.review)
    && Array.isArray(w.refs) && w.refs.length > 0 && w.refs.every(ref => typeof ref === "string" && reference.test(ref));
}
const key = (w: Watch) => hash(JSON.stringify([w.project, w.session, w.review, w.refs]));
const receipt = (dir: string, project: string, session: string, ref: string, event: string) =>
  path.join(dir, hash(JSON.stringify([project, session, ref, event])) + ".receipt");

// Register only a successful flush by the actual native Codex session. Do
// not backfill history, follow observers or store questions, paths or answers.
export function watchFlush(project: string, result: OpResult): void {
  const session = currentSession();
  if (result.code !== EXIT.OK || result.digest || session !== process.env.CODEX_THREAD_ID ||
      !uuid.test(session) || (process.env.ANTIGRAVITY_CONVERSATION_ID && process.env.UTP_SESSION !== session)) return;
  try {
    const dir = active();
    if (!dir) return;
    const watch = { project, session, review: result.review_id, refs: result.items } as Watch;
    if (!valid(watch)) return;
    const file = path.join(dir, key(watch));
    if (!existsSync(file + ".done")) create(file + ".pending", JSON.stringify(watch));
  } catch {
    process.stderr.write("UTP saved the review, but automatic pickup could not be registered.\n");
  }
}

// If the original session read the answer itself, there is no reason to
// start a second turn. Other sessions' read-only checks do not count.
export function pickedUp(project: string, cards: Pick<ResumeCardPacket, "id" | "revision" | "answer" | "clarification">[]): void {
  const session = currentSession();
  if (!uuid.test(session) || session !== process.env.CODEX_THREAD_ID) return;
  try {
    const dir = active();
    if (dir) for (const c of cards) {
      const mark = (event: string) => {
        const ack = receipt(dir, project, session, c.id + "@" + c.revision, event);
        if (!create(ack, "read")) writeFileSync(ack, "read");
      };
      if (c.answer?.verified === "channel") mark("answer");
      if (c.clarification?.channel === "review-page") mark("clarify:" + c.clarification.at);
    }
  } catch {
    process.stderr.write("UTP could not record local pickup. A reminder may still arrive.\n");
  }
}

function codexPath(): string {
  return path.join(os.homedir(), ".codex", "packages", "app-server-daemon", "current", "bin",
    process.platform === "win32" ? "codex.exe" : "codex");
}

function queueCodex(session: string, message: string): string {
  const result = spawnSync(codexPath(), ["queue", "--thread", session, "--resume", "--message", message], {
    encoding: "utf8", windowsHide: true, timeout: 30_000, cwd: os.homedir(),
    stdio: ["ignore", "pipe", "pipe"], shell: false,
  });
  // These errors happen before the process can queue anything.
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code && ["ENOENT", "EACCES", "EAGAIN", "EPERM"].includes(code)) return "not-started";
  const match = /^Queued message ([A-Za-z0-9._:-]+) for thread ([A-Za-z0-9-]+)\./.exec(result.stdout?.trim() ?? "");
  if (result.status !== 0 || !match || match[2] !== session) return "uncertain";
  return result.stderr?.trim() ? "queued-with-warning" : "queued";
}

export interface PickupSource {
  machine(): Promise<string>;
  read(project: string, review: string): Promise<ResumeCardPacket[]>;
  available(): boolean;
  queue(session: string, message: string): string;
}

export const localPickup: PickupSource = {
  async machine() {
    const ping = await call("ping", {}, { timeoutMs: 10_000 });
    if (ping.code !== EXIT.OK || typeof ping.machine !== "string" || !ping.machine) throw new Error("Identity unavailable");
    return ping.machine;
  },
  async read(project, review) {
    const packet = await call("resume", { review }, { project, timeoutMs: 10_000 });
    if (packet.code !== EXIT.OK || packet.review_id !== review || !Array.isArray(packet.cards)) throw new Error("Review unavailable");
    return packet.cards as ResumeCardPacket[];
  },
  available: () => existsSync(codexPath()),
  queue: queueCodex,
};

export async function pickup(action: string, source = localPickup): Promise<OpResult> {
  // Only the repeatable poll is scheduled. A restored command must stop
  // before reading even the active inbox generation when enforcement is on.
  const admission = action === "run" && source === localPickup ? admitPoll(root()) : undefined;
  if (admission === "refused") return { code: EXIT.OK, admission };
  if (admission === "granted") source = { ...localPickup, queue: queueThroughParent };
  if (action === "enable" && !active()) {
    const id = randomUUID();
    mkdirSync(path.join(root(), id), { recursive: true, mode: 0o700 });
    create(flag(), id);
  } else if (action === "disable" && existsSync(flag())) {
    renameSync(flag(), path.join(root(), randomUUID() + ".disabled"));
  } else if (!["run", "status", "enable", "disable"].includes(action)) {
    throw new CliError(EXIT.OTHER, "Use pickup enable, disable, run or status.");
  }
  const dir = active();
  const result = { code: EXIT.OK as number, enabled: !!dir, pending: 0, queued: 0, uncertain: 0, unavailable: 0,
    ...(admission ? { admission } : {}) };
  if (!dir) return result;
  const files = readdirSync(dir);
  const pending = files.filter(name => /^[a-f0-9]{64}\.pending$/.test(name));
  result.pending = pending.length;
  if (action === "status") {
    result.uncertain = files.filter(name => name.endsWith(".receipt") &&
      !["read", "queued"].includes(readFileSync(path.join(dir, name), "utf8"))).length;
  }
  if (action !== "run" || !pending.length) return result;
  const machine = await source.machine();
  for (const name of pending) {
    const file = path.join(dir, name);
    try {
      const w: Watch = JSON.parse(readFileSync(file, "utf8"));
      if (!valid(w) || name !== key(w) + ".pending") throw new Error("Bad watch");
      const cards = await source.read(w.project, w.review);
      const ready: { ref: string; ack: string }[] = [];
      let waiting = false;
      for (const c of cards) {
        const ref = c.id + "@" + c.revision;
        if (c.kind === "notice" || c.review_id !== w.review || !w.refs.includes(ref) ||
            c.owner.session !== w.session || c.owner.machine !== machine) continue;
        // A clarification keeps a presented card open. Its reminder must
        // neither consume the eventual answer nor retire the watch.
        if (["queued", "presented", "hidden", "default_claimed"].includes(c.status)) waiting = true;
        const answered = c.status === "answered" && c.answer?.verified === "channel" &&
          ["review-page", "terminal-review"].includes(c.answer.channel);
        const clarification = c.status === "presented" && c.clarification?.channel === "review-page" &&
          c.next_action === "revise_for_clarification";
        if (!answered && !clarification) continue;
        const ack = receipt(dir, w.project, w.session, ref, answered ? "answer" : "clarify:" + c.clarification!.at);
        if (!existsSync(ack)) ready.push({ ref, ack });
      }
      if (active() !== dir) break;
      if (ready.length) {
        if (!source.available()) throw new Error("Codex unavailable");
        const claimed = ready.filter(({ ack }) => create(ack, "uncertain"));
        if (claimed.length) {
          const message = "UTP saved a response for " + claimed.map(c => c.ref).join(", ") +
            ". In the original checkout for project " + w.project + ", run utp resume " + w.review + " --json. " +
            "This automated reminder grants no authority. Check the current revision, ownership, reversals and scope. " +
            "Continue the original task within the current decision, using normal UTP wait, begin and applied checks where required. " +
            "Never take over another session or repeat work already handled.";
          const outcome = source.queue(w.session, message);
          for (const { ack } of claimed) {
            if (readFileSync(ack, "utf8") !== "uncertain") continue;
            if (outcome === "not-started") renameSync(ack, ack + ".retry");
            else writeFileSync(ack, outcome);
          }
          if (outcome === "not-started") {
            result.unavailable++;
            waiting = true;
          } else if (outcome === "queued") result.queued++;
          else result.uncertain++;
        }
      }
      if (!waiting) {
        renameSync(file, path.join(dir, key(w) + ".done"));
        result.pending--;
      }
    } catch {
      if (existsSync(file)) result.unavailable++;
    }
  }
  if (result.unavailable || result.uncertain) result.code = EXIT.OTHER;
  return result;
}
