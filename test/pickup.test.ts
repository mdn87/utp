import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "./support/tmp.js";
import { pickup, pickedUp, watchFlush, type PickupSource } from "../src/cli/pickup.js";
import type { ResumeCardPacket } from "../src/core/engine.js";

test("pickup is off until explicitly enabled and runs without contacting UTP when idle", () => {
  const home = mkdtempSync(path.join(tmpdir(), "pickup-"));
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
  function run(action: string) {
    const child = spawnSync(process.execPath, [cli, "pickup", action, "--json"], {
      encoding: "utf8", env: { ...process.env, UTP_HOME: home, UTP_SERVER: "" },
    });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  }
  assert.equal(run("status").enabled, false);
  assert.equal(run("enable").enabled, true);
  assert.equal(run("run").queued, 0);
  assert.equal(run("disable").enabled, false);
  assert.equal(run("run").queued, 0);
});

test("enrolled pickup refuses a restored command before reading the inbox", () => {
  const home = mkdtempSync(path.join(tmpdir(), "pickup-"));
  const cli = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
  const run = (action: string, extra = {}) => spawnSync(process.execPath, [cli, "pickup", action, "--json"], {
    encoding: "utf8", env: { ...process.env, UTP_HOME: home, UTP_SERVER: "", ...extra },
    input: "", timeout: 5000,
  });
  assert.equal(run("enable").status, 0);
  const mode = path.join(home, "pickup", "nectan-mode");
  writeFileSync(mode, "shadow");
  assert.equal(JSON.parse(run("run").stdout).enabled, true);
  writeFileSync(mode, "enforce");
  assert.equal(JSON.parse(run("status").stdout).enabled, true);
  // A poll that even opens the generation marker would throw here.
  writeFileSync(path.join(home, "pickup", "enabled"), "not a generation");
  for (const env of [{}, { UTP_NECTAN_PIPE: "1" }]) {
    const result = run("run", env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).admission, "refused");
  }
  assert.notEqual(run("status").status, 0);
});

const project = "prj-abcdef123456";
const review = "V-20260701-1234abcd";
const session = randomUUID();
const owner = { session, machine: "workstation" };
const answer = { channel: "review-page", verified: "channel", value: "decline", note: "private note",
  at: "2026-07-01T10:20:00Z", machine: "browser", session: "reviewer" } as const;
const first: ResumeCardPacket = {
  id: "R-20260701-aabbccdd", revision: 1, review_id: review, kind: "approve", level: 3, owner,
  answer, question: "Private question?", status: "answered", stale_files: [], authorization: null,
  needs_takeover: true, next_action: "continue",
};
const second = { ...first, id: "R-20260701-aabbccde" };
const flush = { code: 0, review_id: review, items: [first.id + "@1", second.id + "@1"] };

async function fixture(t: TestContext) {
  const home = mkdtempSync(path.join(tmpdir(), "pickup-home-"));
  const original = process.env;
  t.after(() => { process.env = original; });
  process.env = { ...original, UTP_HOME: home, CODEX_THREAD_ID: session, UTP_SESSION: "" };
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  const messages: string[] = [];
  const source: PickupSource = {
    async machine() { return owner.machine; },
    async read(p, v) {
      assert.equal(p, project);
      assert.equal(v, review);
      return [first, second];
    },
    available: () => true,
    queue(id, message) {
      assert.equal(id, session);
      messages.push(message);
      return "queued";
    },
  };
  watchFlush(project, flush);
  await pickup("enable");
  assert.equal((await pickup("status")).pending, 0);
  const dir = path.join(home, "pickup", readFileSync(path.join(home, "pickup/enabled"), "utf8"));
  return { messages, source, dir };
}

test("one neutral wake-up per saved batch even with two polls and duplicate flushes", async t => {
  const { source, messages, dir } = await fixture(t);
  watchFlush(project, flush);
  watchFlush(project, flush);
  assert.equal((await pickup("status")).pending, 1);
  await Promise.all([pickup("run", source), pickup("run", source)]);
  watchFlush(project, flush);
  assert.equal((await pickup("run", source)).pending, 0);
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, new RegExp("utp resume " + review + " --json"));
  assert.ok(messages[0]!.includes(project));
  const stored = readdirSync(dir).map(f => readFileSync(path.join(dir, f), "utf8")).join("");
  assert.doesNotMatch(stored + messages[0], /private|decline|browser|reviewer/i);
});

test("only newly flushed, native, owned reviews in the enabled period are eligible", async t => {
  const { source, messages } = await fixture(t);
  watchFlush(project, { ...flush, code: 1 });
  watchFlush(project, { ...flush, digest: true });
  watchFlush(project, { ...flush, review_id: review + " injected" });
  watchFlush(project, { ...flush, items: ["@1"] });
  process.env.UTP_SESSION = randomUUID();
  watchFlush(project, flush);
  process.env.UTP_SESSION = "";
  process.env.ANTIGRAVITY_CONVERSATION_ID = randomUUID();
  watchFlush(project, flush);
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  assert.equal((await pickup("status")).pending, 0);
  watchFlush(project, flush);
  await pickup("disable");
  await pickup("enable");
  assert.equal((await pickup("run", source)).pending, 0);
  assert.deepEqual(messages, []);
});

test("ignore replaced, unverified, completed and transferred decisions", async t => {
  const { source, messages } = await fixture(t);
  watchFlush(project, flush);
  source.read = async () => [
    { ...first, revision: 2 }, { ...first, review_id: "V-20260701-abcdef01" },
    { ...first, owner: { ...owner, machine: "other" } }, { ...first, owner: { ...owner, session: randomUUID() } },
    { ...first, status: "applied" }, { ...first, status: "granted" }, { ...first, status: "expired" },
    { ...first, kind: "notice" }, { ...first, answer: { ...answer, verified: "none" } },
    { ...first, answer: { ...answer, channel: "conversation" } },
  ];
  assert.equal((await pickup("run", source)).queued, 0);
  assert.deepEqual(messages, []);
});

test("wait for deferred cards and distinguish owner reads from observers", async t => {
  const { source, messages } = await fixture(t);
  watchFlush(project, flush);
  pickedUp(project, [first]);
  process.env.CODEX_THREAD_ID = randomUUID();
  pickedUp(project, [second]);
  source.read = async () => [first, { ...second, status: "hidden", answer: null }];
  assert.equal((await pickup("run", source)).pending, 1);
  assert.deepEqual(messages, []);
  source.read = async () => [first, { ...second, answer: { ...answer, channel: "terminal-review" } }];
  assert.equal((await pickup("run", source)).queued, 1);
  assert.equal(messages.length, 1);
});

test("retry read failures and missing tools, never re-send an uncertain delivery", async t => {
  const { source } = await fixture(t);
  watchFlush(project, flush);
  assert.equal((await pickup("run", { ...source, read: async () => { throw new Error(); } })).pending, 1);
  assert.equal((await pickup("run", { ...source, available: () => false })).unavailable, 1);
  assert.equal((await pickup("run", { ...source, queue: () => "not-started" })).pending, 1);
  assert.equal((await pickup("run", { ...source, queue: () => "not-started" })).unavailable, 1);
  let count = 0;
  source.queue = () => { count++; return "uncertain"; };
  assert.equal((await pickup("run", source)).uncertain, 1);
  assert.ok(Number((await pickup("status")).uncertain) > 0);
  assert.equal((await pickup("run", source)).queued, 0);
  assert.equal(count, 1);
});

test("a clarification and a later answer to that same card each wake the author once", async t => {
  const { source, messages } = await fixture(t);
  watchFlush(project, { ...flush, items: [first.id + "@1"] });
  const clarified: ResumeCardPacket = { ...first, status: "presented", answer: null, next_action: "revise_for_clarification",
    clarification: { channel: "review-page", note: "private question", at: answer.at } };
  source.read = async () => [clarified];
  assert.equal((await pickup("run", source)).pending, 1);
  pickedUp(project, [clarified]);
  assert.equal((await pickup("run", source)).queued, 0);
  // Even if a service retains a previous clarification, an actual answer wins.
  source.read = async () => [{ ...first, clarification: clarified.clarification }];
  assert.equal((await pickup("run", source)).queued, 1);
  assert.equal((await pickup("run", source)).pending, 0);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(message => message.includes(first.id + "@1")));
  assert.doesNotMatch(messages.join(""), /private/i);
});
