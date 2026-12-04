// The HTTP front of the UTP service. One endpoint, POST /v1/op, takes
// {op, project?, args?, op_id?, session?} with a bearer token and answers with
// the operation's result as JSON. `wait` is held open until the request is
// answered, something else ends the wait, or the timeout passes.

import http from "node:http";
import type { AddressInfo } from "node:net";
import type { DeliveryAdapter } from "../core/delivery-adapter.js";
import { Engine } from "../core/engine.js";
import { EXIT, type Actor, type OpResult } from "../core/types.js";
import { Service } from "./service.js";
import { MAX_ATTACHMENT_BYTES } from "../core/attachment.js";
import { putAttachment } from "./attachments.js";
import { ReviewPages } from "./review-page.js";
import { checkReviewerSocket, handleReviewerInbox, inboxLabel } from "./reviewer-inbox.js";
import { ReviewDeliveries, type NotificationOptions } from "./review-delivery.js";
import { TokenBook, tokenFile } from "./tokens.js";
import { hasNativeTranscript, readNativeTurns, type TranscriptRoots } from "./transcripts.js";

export const DEFAULT_PORT = 7340;
const MAX_BODY = 1024 * 1024;

export interface ServeOptions {
  dataDir: string;
  host?: string;
  port?: number;
  reviewOrigin?: string;
  reviewInboxSocket?: string;
  transcriptRoots?: TranscriptRoots;
  notifications?: NotificationOptions;
  inboxDir?: string;
  formatInboxItem?: DeliveryAdapter["formatInboxItem"];
  reportExport?: boolean;
  now?: () => Date;
  /** Longest single wait the service holds open; clients wait again for longer timeouts. */
  maxWaitMs?: number;
  /** How often a held wait re-checks deadlines such as leases and hide-until times. */
  recheckMs?: number;
  log?: (line: string) => void;
}

export interface RunningService {
  url: string;
  service: Service;
  close(): Promise<void>;
}

interface OpBody {
  op?: unknown;
  project?: unknown;
  args?: unknown;
  op_id?: unknown;
  session?: unknown;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: http.IncomingMessage, limit = MAX_BODY): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        chunks.length = 0;
        resolve(undefined);
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function holdWait(engine: Engine, args: Record<string, unknown>, actor: Actor, opId: string | undefined,
  limitMs: number, recheckMs: number, gone: AbortSignal, sources?: TranscriptRoots): Promise<OpResult> {
  const timeoutS = Number(args.timeout_s ?? 0);
  const deadline = Date.now() + Math.min(Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS * 1000 : 0, limitMs);
  for (;;) {
    const blocked = await engine.refreshChat(args.id, who => readNativeTurns(sources ?? {}, who));
    if (blocked) return blocked;
    const r = engine.run("wait", args, actor, opId);
    if (r.code !== EXIT.WAITING || Date.now() >= deadline || gone.aborted) return r;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        engine.events.off("commit", done);
        gone.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, Math.min(recheckMs, deadline - Date.now())));
      engine.events.on("commit", done);
      gone.addEventListener("abort", done);
    });
  }
}

export async function startServer(opts: ServeOptions): Promise<RunningService> {
  if (opts.inboxDir && opts.reportExport) throw new Error("choose one morning report delivery mode");
  const reviewOrigin = opts.reviewOrigin ? new URL(opts.reviewOrigin) : undefined;
  if (reviewOrigin && (!["http:", "https:"].includes(reviewOrigin.protocol) || reviewOrigin.pathname !== "/"
      || reviewOrigin.search || reviewOrigin.hash || reviewOrigin.username || reviewOrigin.password)) {
    throw new Error("review origin must be a bare HTTP or HTTPS origin");
  }
  if (opts.reviewInboxSocket) checkReviewerSocket(opts.reviewInboxSocket, reviewOrigin);
  const service = new Service(opts.dataDir, opts.now);
  const tokens = new TokenBook(tokenFile(opts.dataDir));
  const limitMs = opts.maxWaitMs ?? 5 * 60 * 1000;
  const recheckMs = opts.recheckMs ?? 30 * 1000;
  const log = opts.log ?? (() => {});
  const deliveries = (opts.notifications || opts.inboxDir)
    ? new ReviewDeliveries(service, log, opts.notifications, opts.inboxDir, opts.formatInboxItem) : undefined;
  const activeWaiters = new Map<string, { project: string; requestId: string; actor: Actor }>();
  const waitersFor = (project: string, reviewId: string): Actor[] => {
    const engine = service.engine(project);
    if (!(engine instanceof Engine)) return [];
    const shown = engine.run("show", { id: reviewId }, { machine: "service", session: "waiters" }).review as { items?: { id: string }[] } | undefined;
    const ids = new Set((shown?.items ?? []).map((i) => i.id));
    const out: Actor[] = [];
    const seen = new Set<string>();
    for (const w of activeWaiters.values()) {
      const k = `${w.actor.machine}\0${w.actor.session}`;
      if (w.project === project && ids.has(w.requestId) && !seen.has(k)) {
        seen.add(k);
        out.push(w.actor);
      }
    }
    return out;
  };
  let pages: ReviewPages | undefined;

  const listener = (handler: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>) =>
    http.createServer((req, res) => handler(req, res).catch((e: unknown) => {
      log(`error: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
      if (!res.headersSent) send(res, 500, { code: EXIT.OTHER, message: "the service hit an internal error; see its log" });
    }));
  const server = listener(handle);

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!opts.reviewInboxSocket && pages && req.url?.startsWith("/review/")) {
      await pages.handle(req, res, readBody);
      return;
    }
    const attachmentUpload = req.url === "/v1/attachment";
    if (req.method !== "POST" || (req.url !== "/v1/op" && !attachmentUpload)) {
      send(res, 404, { code: EXIT.NOT_FOUND, message: "the UTP service answers POST /v1/op" });
      return;
    }
    const auth = req.headers.authorization ?? "";
    const machine = auth.startsWith("Bearer ") ? tokens.machineFor(auth.slice(7).trim()) : undefined;
    if (!machine) {
      send(res, 401, { code: EXIT.OTHER, message: "token refused" });
      return;
    }
    const text = await readBody(req, attachmentUpload ? Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 4096 : MAX_BODY);
    if (text === undefined) {
      send(res, 413, { code: attachmentUpload ? EXIT.CHECK_FAILED : EXIT.OTHER, message: attachmentUpload ? "Evidence file exceeds 8 MiB." : "request body over 1 MiB" });
      return;
    }
    let body: OpBody;
    try {
      body = JSON.parse(text) as OpBody;
    } catch {
      send(res, 400, { code: EXIT.OTHER, message: "the request body isn't JSON" });
      return;
    }
    const args = typeof body.args === "object" && body.args !== null && !Array.isArray(body.args)
      ? (body.args as Record<string, unknown>) : {};
    if (attachmentUpload !== (body.op === "attachment.put")) {
      send(res, 400, { code: EXIT.OTHER, message: "Use the evidence upload endpoint only for evidence files." });
      return;
    }
    if (typeof body.op !== "string" || (body.op_id !== undefined && typeof body.op_id !== "string")) {
      send(res, 400, { code: EXIT.OTHER, message: "op must be text, and op_id text when given" });
      return;
    }
    const session = typeof body.session === "string" && body.session.trim() ? body.session.trim().slice(0, 200) : "default";
    const actor: Actor = { machine, session };
    const opId = typeof body.op_id === "string" ? body.op_id : undefined;
    if (opts.reportExport && body.op === "report.pending") {
      const pending = service.projects().flatMap((project) => {
        const engine = service.engine(project.id);
        return engine instanceof Engine ? engine.noticeDigests(inboxLabel(project)).map((digest) => ({ ...digest, project: project.id })) : [];
      });
      send(res, 200, { code: EXIT.OK, pending });
      return;
    }
    const global = service.global(body.op, args, actor, opId);
    if (global) {
      send(res, 200, global);
      return;
    }
    if (typeof body.project !== "string") {
      send(res, 200, { code: EXIT.OTHER, message: "this operation needs a project; run utp init or utp link in the checkout" });
      return;
    }
    const engine = service.engine(body.project);
    if (!(engine instanceof Engine)) {
      send(res, 200, engine);
      return;
    }
    if (attachmentUpload) {
      send(res, 200, putAttachment(service.storesDir, body.project, args));
      return;
    }
    if (opts.reportExport && body.op === "report.received") {
      const digest = engine.noticeDigests().find((item) => item.review === args.review);
      if (digest) engine.recordDigest(digest);
      send(res, 200, { code: EXIT.OK });
      return;
    }
    if (body.op === "review-page.prepare" && pages) {
      send(res, 200, pages.prepare(body.project, actor, args.review));
      return;
    }
    if (body.op === "wait") {
      const gone = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) gone.abort();
      });
      const reqId = typeof args.id === "string" ? args.id.split("@")[0]! : "";
      const waiterKey = reqId ? `${body.project}:${reqId}:${actor.machine}:${actor.session}:${Math.random()}` : "";
      if (waiterKey) activeWaiters.set(waiterKey, { project: body.project, requestId: reqId, actor });
      try {
        const r = await holdWait(engine, args, actor, opId, limitMs, recheckMs, gone.signal, opts.transcriptRoots);
        if (!gone.signal.aborted) send(res, 200, r);
      } finally {
        if (waiterKey) activeWaiters.delete(waiterKey);
      }
      return;
    }
    if (body.op === "begin") {
      const blocked = await engine.refreshChat(args.grant, who => readNativeTurns(opts.transcriptRoots ?? {}, who));
      if (blocked) { send(res, 200, blocked); return; }
    }
    const turns = opts.transcriptRoots && args.channel === "conversation" && (body.op === "presented" || body.op === "answer")
      ? await readNativeTurns(opts.transcriptRoots, actor) : undefined;
    const result = engine.run(body.op, body.op === "flush"
      ? { ...args, notify: !!opts.notifications, digest: !!opts.inboxDir || opts.reportExport === true } : args, actor, opId, turns);
    if (body.op === "flush") deliveries?.kick();
    if (result.code === EXIT.OK && (body.op === "status" || body.op === "flush")) {
      send(res, 200, { ...result, chat_provenance: await hasNativeTranscript(opts.transcriptRoots, actor) });
      return;
    }
    send(res, 200, result);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? DEFAULT_PORT, opts.host ?? "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  const host = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  const pageHost = addr.address === "0.0.0.0" ? "127.0.0.1" : addr.address === "::" ? "[::1]" : host;
  pages = new ReviewPages(reviewOrigin ?? new URL(`http://${pageHost}:${addr.port}`), service,
    opts.now ? () => opts.now!().getTime() : Date.now, !!opts.reviewInboxSocket, waitersFor);
  const reviewer = opts.reviewInboxSocket
    ? listener((req, res) => handleReviewerInbox(req, res, service, pages!, readBody, waitersFor)) : undefined;
  if (reviewer) {
    try {
      await new Promise<void>((resolve, reject) => {
        reviewer.once("error", reject);
        reviewer.listen(opts.reviewInboxSocket, resolve);
      });
    } catch (error) {
      server.close();
      service.close();
      throw error;
    }
  }
  deliveries?.start();
  return {
    url: `http://${host}:${addr.port}`,
    service,
    close: async () => {
      const closingDeliveries = deliveries?.close();
      await Promise.all([server, ...(reviewer ? [reviewer] : [])].map((s) => new Promise<void>((resolve) => {
        s.close(() => resolve());
        s.closeAllConnections();
      })));
      await closingDeliveries;
      service.close();
    },
  };
}
