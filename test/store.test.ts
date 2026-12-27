import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./support/tmp.js";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventStore, StoreBusyError, staleLockReason, type HolderProbe } from "../src/core/store.js";

const fresh = () => mkdtempSync(path.join(tmpdir(), "utp-store-"));
const writer = fileURLToPath(new URL("./fixtures/crash-writer.js", import.meta.url));
const event = (op_id: string, value: number) => ({
  type: "test.write", at: "2026-11-22T00:00:00Z", op_id, data: { value }, result: { value },
});

test("a committed operation returns its first result when retried", () => {
  const dir = fresh();
  const a = new EventStore(dir);
  a.open();
  const first = a.append(event("op-1", 1));
  const again = a.append(event("op-1", 2));
  assert.deepEqual(again.result, { value: 1 });
  assert.equal(again.seq, first.seq);
  a.close();
  const b = new EventStore(dir);
  b.open();
  assert.equal(b.all().length, 1);
  assert.deepEqual(b.append(event("op-1", 3)).result, { value: 1 });
  b.close();
});

test("payloads are stored by content hash and read back intact", () => {
  const dir = fresh();
  const s = new EventStore(dir);
  s.open();
  const e = s.append(event("op-p", 1), { body: { question: "Which one?", n: [1, 2] } });
  const sha = e.payloads?.body;
  assert.ok(sha && /^[0-9a-f]{64}$/.test(sha));
  assert.deepEqual(s.getPayload(sha), { question: "Which one?", n: [1, 2] });
  s.close();
});

test("a torn last line is moved to quarantine and its operation counts as not done", () => {
  const dir = fresh();
  const s = new EventStore(dir);
  s.open();
  s.append(event("op-a", 1));
  s.close();
  writeFileSync(path.join(dir, "events.jsonl"), readFileSync(path.join(dir, "events.jsonl"), "utf8") + '{"seq":2,"type":"test.wr');
  const t = new EventStore(dir);
  t.open();
  assert.equal(t.all().length, 1);
  assert.equal(t.findOp("op-b"), undefined);
  const q = readFileSync(path.join(dir, "quarantine.jsonl"), "utf8").trim().split("\n");
  assert.equal(q.length, 1);
  assert.match(q[0] ?? "", /torn/);
  t.append(event("op-b", 2));
  assert.equal(t.all().length, 2);
  t.close();
});

test("a complete last line that doesn't parse is quarantined too", () => {
  const dir = fresh();
  const s = new EventStore(dir);
  s.open();
  s.append(event("op-a", 1));
  s.close();
  writeFileSync(path.join(dir, "events.jsonl"), readFileSync(path.join(dir, "events.jsonl"), "utf8") + "{not json}\n");
  const t = new EventStore(dir);
  t.open();
  assert.equal(t.all().length, 1);
  assert.ok(existsSync(path.join(dir, "quarantine.jsonl")));
  t.close();
});

test("a second store on the same folder is refused while the first holds the lock", () => {
  const dir = fresh();
  const a = new EventStore(dir);
  a.open();
  assert.throws(() => new EventStore(dir).open(), StoreBusyError);
  a.close();
  const b = new EventStore(dir);
  b.open();
  b.close();
});

for (const crashAt of ["after-payload", "mid-event", "after-event"] as const) {
  test(`killing the writer ${crashAt}, then retrying the same operation, commits exactly once`, () => {
    const dir = fresh();
    const killed = spawnSync(process.execPath, [writer, dir, "op-crash", crashAt], { encoding: "utf8" });
    assert.notEqual(killed.status, 0, "the first writer should have died");
    // The dead writer left its lock behind; the retry must take it over.
    const retry = spawnSync(process.execPath, [writer, dir, "op-crash"], { encoding: "utf8" });
    assert.equal(retry.status, 0, retry.stderr);
    assert.deepEqual(JSON.parse(retry.stdout), { ok: true, value: 42 });
    const s = new EventStore(dir);
    s.open();
    const matching = s.all().filter((e) => e.op_id === "op-crash");
    assert.equal(matching.length, 1);
    assert.equal(s.all().length, 1);
    const sha = matching[0]?.payloads?.body;
    assert.ok(sha);
    assert.deepEqual(s.getPayload(sha), { hello: "world" });
    assert.equal(existsSync(path.join(dir, "quarantine.jsonl")), crashAt === "mid-event");
    s.close();
  });
}

// The fault this guards: a machine restarted while a store was open, so its
// lock file stayed. In the new boot the old process id was the id of a thread
// in another process. "Is something running with this id" said yes, and the
// store refused every command from then on.
// These run against what a real machine answers. The last two name this
// test's own process, which is running, so only what the lock recorded can
// mark it stale.
const aThread = (): number => {
  const id = readdirSync("/proc/self/task").map(Number).find((task) => task !== process.pid);
  assert.ok(id, "the test process has more than one thread");
  return id;
};
const leftBehind: Array<[string, () => object, RegExp]> = [
  ["a lock whose id now belongs to a thread", () => ({ pid: aThread() }), /thread/],
  ["a lock from an earlier boot whose id a process has", () => ({ pid: process.pid, boot_id: "an-earlier-boot" }), /before this machine last started/],
  ["a lock whose id went to a process that started later", () => ({ pid: process.pid, start_ticks: 1 }), /started later/],
];
for (const [what, holder, why] of leftBehind) {
  test(`${what} is taken over, and the old lock is written down`, { skip: process.platform !== "linux" }, () => {
    const dir = fresh();
    const left = JSON.stringify({ ...holder(), host: hostname(), started_at: "2026-01-01T00:00:00.000Z" });
    writeFileSync(path.join(dir, "store.lock"), left);
    const store = new EventStore(dir);
    store.open();
    store.close();
    const kept = readFileSync(path.join(dir, "quarantine.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { reason: string; text: string });
    assert.equal(kept.length, 1);
    assert.match(kept[0]!.reason, why);
    assert.equal(kept[0]!.text, left);
  });
}

// The decision itself, with what the machine would answer supplied, so every platform tests it.
const answers = (over: Partial<HolderProbe> = {}): HolderProbe => ({
  alive: () => true,
  isThread: () => false,
  bootId: () => "boot-a",
  startTicks: () => 1000,
  ...over,
});
const held = { pid: 41, host: "here", started_at: "2026-01-01T00:00:00.000Z", boot_id: "boot-a", start_ticks: 1000 };

test("a lock is honoured while its holder runs, in the boot and with the start it recorded", () => {
  assert.equal(staleLockReason(held, "here", answers()), null);
});

test("a lock is stale once its process has ended", () => {
  assert.equal(staleLockReason(held, "here", answers({ alive: () => false })), "its process has ended");
});

test("a lock is stale when its id names a thread, even an older lock that records nothing more", () => {
  const older = { pid: 41, host: "here", started_at: "2026-01-01T00:00:00.000Z" };
  assert.match(staleLockReason(older, "here", answers({ isThread: () => true })) ?? "", /thread/);
});

test("a lock from an earlier boot is stale though a process has its id", () => {
  assert.match(staleLockReason(held, "here", answers({ bootId: () => "boot-b" })) ?? "", /before this machine last started/);
});

test("a lock is stale when its id went to a process that started later", () => {
  assert.match(staleLockReason(held, "here", answers({ startTicks: () => 2500 })) ?? "", /started later/);
});

test("what the machine cannot tell is never held against a running holder", () => {
  const unknown = answers({ isThread: () => null, bootId: () => null, startTicks: () => null });
  assert.equal(staleLockReason(held, "here", unknown), null);
});

test("an older lock is honoured while a process has its id", () => {
  assert.equal(staleLockReason({ pid: 41, host: "here" }, "here", answers()), null);
});

test("a lock from another machine is never judged here", () => {
  assert.equal(staleLockReason({ ...held, host: "elsewhere" }, "here", answers({ alive: () => false })), null);
});
