// Tests for lane-boundary intake rules (S34, S35), optional request_intent,
// and session opt-out (P01) across checkRequest, Engine, and CLI processes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "./support/tmp.js";
import { checkDocument, checkDocumentAdvice, checkLaneRules, checkRequest, laneAdvice } from "../src/core/check.js";
import { Engine } from "../src/core/engine.js";
import { EventStore } from "../src/core/store.js";
import { EXIT, type RequestBody } from "../src/core/types.js";
import { cardMarkdown, type RequestView } from "../src/cli/render.js";
import { checkSessionDisabled, sessionDisableFile } from "../src/cli/client.js";
import { reviewHtml } from "../src/server/review-html.js";
import { startServer } from "../src/server/http.js";
import { createToken } from "../src/server/tokens.js";

const CLI = fileURLToPath(new URL("../src/cli/main.js", import.meta.url));
const EVIDENCE = [{ claim: "Checked staging logs on the target.", kind: "observed", source: "staging-report", date: "2026-12-30" }];

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function utp(args: string[], opts: { cwd: string; home: string; input?: string; env?: Record<string, string | undefined> }): Promise<Run> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, UTP_HOME: opts.home, UTP_SESSION: "session-a" };
    delete env.UTP_SERVER;
    delete env.UTP_PROJECT;
    delete env.UTP_DISABLED;
    delete env.UTP_DISABLE_REASON;
    delete env.CODEX_THREAD_ID;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    const child = spawn(process.execPath, [CLI, ...args], { cwd: opts.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (stderr += c.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(opts.input ?? "");
  });
}

function repo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "utp-lane-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  return dir;
}

const durableApprove = (question: string, action: string, target: string, extra: Partial<RequestBody> = {}): RequestBody => ({
  kind: "approve",
  question,
  why_now: "This change affects shared infrastructure and cannot be undone locally.",
  options: [
    {
      id: "yes",
      label: "Approve full scope",
      consequence: "Applies the change to the full target.",
      authorization: { action, target, scope: "production target" },
    },
    {
      id: "narrow",
      narrower_than: "yes",
      label: "Approve staging first",
      consequence: "Applies the change only to staging.",
      authorization: { action, target, scope: "staging target" },
    },
    { id: "no", label: "Hold", consequence: "No changes are applied." },
  ],
  evidence: EVIDENCE,
  stakes: { reversibility: "one_way" },
  level: 3,
  level_reason: "Reaches shared infrastructure outside the local repo.",
  ...extra,
});

const validChoose = (extra: Partial<RequestBody> = {}): RequestBody => ({
  kind: "choose",
  category: "approach",
  question: "Which caching strategy should the importer use?",
  why_now: "The two choices differ in memory cost and rebuild time.",
  options: [
    { id: "a", label: "Disk cache", consequence: "Uses less memory with slower cold starts." },
    { id: "b", label: "Memory cache", consequence: "Faster reads with higher memory use." },
  ],
  stakes: { reversibility: "easy" },
  level: 2,
  level_reason: "Reversible trade-off between memory and startup time.",
  ...extra,
});

test("S34 accepts legitimate durable approvals and handoffs without request_intent", () => {
  const passFixtures: [string, RequestBody][] = [
    ["deploy approval mentioning run", durableApprove("Approve deploying release 2.4 to production?", "run deploy script", "release-2.4")],
    ["credential rotation", durableApprove("Approve rotating the production signing key?", "rotate credentials", "signing-key")],
    ["scheduled task enable", durableApprove("Approve enabling the nightly cleanup scheduled task?", "install scheduled task", "nightly-cleanup")],
    ["destructive migration", durableApprove("Approve running the destructive schema migration?", "run schema migration", "orders-db")],
    ["handoff with shell command text", {
      kind: "handoff",
      question: "Can you complete the manual verification step?",
      why_now: "Local access is needed to run the verification.",
      steps: [{
        id: "s1",
        actor: "the person",
        machine: "workstation",
        shell: "bash",
        command: "run this shell command",
        expected_result: "Prints ok",
        tested: false,
        why_person: "Requires hardware key access.",
      }],
      stakes: { reversibility: "easy" },
      level: 2,
      level_reason: "Requires a manual hardware step.",
    }],
    ["accept with turn finished in evidence and in progress in why_now", {
      kind: "accept",
      question: "Does the release package cover the acceptance goals?",
      why_now: "Work is in progress on downstream notes, and the package is ready to check.",
      goals: [{
        id: "g1",
        goal: "All unit checks pass.",
        coverage: "covered",
        evidence: [{ claim: "Turn finished with 42 passing checks.", kind: "observed", source: "ci-log", date: "2026-12-30" }],
      }],
      stakes: { reversibility: "easy" },
      level: 2,
      level_reason: "Operator checks whether the result covers the goals.",
    }],
    ["consequential notice", {
      kind: "notice",
      question: "Switched the export layout to keep wide columns aligned",
      why_now: "Existing downstream parsers see the updated column order on the next run.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Informs the operator of a completed layout change.",
    }],
    ["notice about session idle timeout config", {
      kind: "notice",
      question: "Raised the session idle timeout to 30 minutes",
      why_now: "Idle worker connections now stay warm across short gaps.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Informs the operator of a timeout configuration change.",
    }],
    ["notice about heartbeat check interval", {
      kind: "notice",
      question: "Switched the heartbeat check interval to 60s",
      why_now: "Health polling runs half as often while keeping the same alert threshold.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Informs the operator of a monitoring interval change.",
    }],
    ["design choose about process launcher", validChoose({
      question: "Should we use systemd as the launcher for the exporter?",
      why_now: "Two supervisor options have different restart guarantees.",
    })],
    ["staging worker fleet launch approval", durableApprove("Can I launch the worker fleet on staging?", "launch staging fleet", "staging-workers")],
    ["firewall network permission approval", durableApprove("Approve firewall network permission for external webhook egress?", "update firewall policy", "webhook-egress", { request_intent: "external_system" })],
    ["stalled project asking a real decision", validChoose({
      question: "The migration session stalled on step 3; should we retry or switch to the fallback importer?",
      why_now: "Two recovery paths have different runtime costs.",
    })],
  ];

  for (const [label, body] of passFixtures) {
    assert.deepEqual(checkLaneRules(body), [], `lane rules should accept: ${label}`);
    assert.deepEqual(checkRequest(body), [], `checkRequest should accept: ${label}`);
  }
});

test("S34 and S35 refuse unmistakable runtime permissions and pure status chatter with suggested_lane", () => {
  const s34Cases: [string, RequestBody][] = [
    ["one shell command", durableApprove("Approve running this shell command?", "run shell command", "local-repo")],
    ["sandbox escalation", durableApprove("Approve sandbox escalation for network access?", "sandbox escalation", "local-session")],
    ["launcher delegation", durableApprove("May I delegate to another launcher to run the build?", "launcher delegation", "local-session")],
    ["additional agent messaging", durableApprove("May I message that additional agent as the launcher?", "delegate to agent", "local-session")],
    ["explicit runtime request_intent", durableApprove("Approve deploying release 2.4?", "deploy release", "release-2.4", { request_intent: "shell_command" })],
  ];
  for (const [label, body] of s34Cases) {
    const failures = checkRequest(body);
    const s34 = failures.find((f) => f.rule === "S34-native-permission");
    assert.ok(s34, `expected S34-native-permission for ${label}, got ${JSON.stringify(failures)}`);
    assert.equal(s34.waivable, false);
    assert.equal(s34.suggested_lane, "native_permission");
    assert.match(s34.message, /request_intent/);
  }

  const s35Cases: [string, RequestBody][] = [
    ["turn finished notice", {
      kind: "notice",
      question: "Turn finished",
      why_now: "The agent finished the last turn.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Status update.",
    }],
    ["session stalled notice", {
      kind: "notice",
      question: "Session stalled heartbeat update",
      why_now: "No new output for ten minutes.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Status update.",
    }],
    ["ack-only status choose", validChoose({
      question: "Session heartbeat update.",
      options: [
        { id: "a", label: "OK", consequence: "Dismisses the update." },
        { id: "b", label: "Noted", consequence: "Acknowledges the update." },
      ],
    })],
  ];
  for (const [label, body] of s35Cases) {
    const failures = checkRequest(body);
    const s35 = failures.find((f) => f.rule === "S35-session-status");
    assert.ok(s35, `expected S35-session-status for ${label}, got ${JSON.stringify(failures)}`);
    assert.equal(s35.waivable, false);
    assert.equal(s35.suggested_lane, "session_chat");
  }

  // Invalid request_intent fails with S26-fields.
  const badIntent = checkRequest({ ...validChoose(), request_intent: "invalid_scope" as never });
  assert.ok(badIntent.some((f) => f.rule === "S26-fields"));
});

test("durable request_intent downgrades S34 phrase match to advice, renders on card, and grants nothing", () => {
  const card = durableApprove(
    "Approve running this shell command for the production deployment?",
    "run shell command",
    "production-cluster",
    { request_intent: "deployment" },
  );
  assert.deepEqual(checkRequest(card), []);
  const advice = laneAdvice(card);
  assert.equal(advice.length, 1);
  assert.equal(advice[0]!.rule, "S34-native-permission");
  assert.equal(advice[0]!.suggested_lane, "native_permission");
  assert.deepEqual(checkDocumentAdvice(card as unknown as Record<string, unknown>), advice);

  const view: RequestView = { id: "R-20261230-abcdef01", revision: 1, current: true, status: "presented", body: card, answer: null, flags: [] };
  const md = cardMarkdown(view);
  assert.match(md, /Declared durable scope: \*\*deployment\*\*.*does not grant authority/);
  const html = reviewHtml({ id: "V-20261230-abcdef01", items: [view] }, "tok");
  assert.match(html, /Declared durable scope:<\/strong> deployment \(author declaration only; does not grant authority\)/);

  // Ambiguous wording without durable intent produces advice and still passes.
  const ambiguous = durableApprove("Approve running the script for the release?", "run deploy script", "release-2.4");
  assert.deepEqual(checkRequest(ambiguous), []);
  assert.ok(laneAdvice(ambiguous).some((a) => a.rule === "A34-lane-advice"));
});

test("Engine enforces S34/S35 on ask, revise, and legacy queued cards in flush without breaking replay", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "utp-engine-lane-"));
  const store = new EventStore(dir);
  store.open();
  const actor = { machine: "test-host", session: "s1" };
  const legacyRuntimeCard = durableApprove("Approve running this shell command?", "run shell command", "local-repo");

  // Simulate a legacy queued card written before S34 existed.
  const reviewId = "V-20261229-11111111";
  const reqId = "R-20261229-22222222";
  const askedAt = "2026-12-29T20:00:00.000Z";
  store.append({
    type: "request.asked",
    at: askedAt,
    actor,
    data: { id: reqId, revision: 1, basis: {}, review_id: reviewId, owner: actor },
    result: { code: EXIT.OK, id: reqId, revision: 1, review_id: reviewId },
  }, { body: legacyRuntimeCard });

  // Replay via load() must succeed cleanly.
  const engine = new Engine(store, () => new Date("2026-12-30T00:00:00.000Z"));
  engine.load();

  const eventsBeforeRefusals = store.all().length;

  // Direct ask of a runtime permission card fails through the engine with CHECK_FAILED (20).
  const asked = engine.run("ask", { body: legacyRuntimeCard, basis: {} }, actor);
  assert.equal(asked.code, EXIT.CHECK_FAILED);
  const askFailures = asked.failures as { rule: string; suggested_lane?: string }[];
  assert.equal(askFailures[0]?.rule, "S34-native-permission");
  assert.equal(askFailures[0]?.suggested_lane, "native_permission");
  assert.equal(store.all().length, eventsBeforeRefusals, "refused ask must not append any event");

  // Flushing the legacy queued card refuses before delivery with CHECK_FAILED (20).
  const flushed = engine.run("flush", { review: reviewId }, actor);
  assert.equal(flushed.code, EXIT.CHECK_FAILED);
  const flushFailures = flushed.failures as { rule: string; suggested_lane?: string }[];
  assert.equal(flushFailures[0]?.rule, "S34-native-permission");
  assert.equal(flushFailures[0]?.suggested_lane, "native_permission");
  assert.equal(store.all().length, eventsBeforeRefusals, "refused flush must not append any event");

  // Existing queued card can still be cancelled or revised to a valid durable card.
  const revised = engine.run("revise", {
    id: reqId,
    body: durableApprove("Approve deploying release 2.4 to production?", "deploy release", "release-2.4"),
    basis: {},
  }, actor);
  assert.equal(revised.code, EXIT.OK);
  assert.equal(revised.revision, 2);

  // Unrelated NOT_ALLOWED (19) does NOT carry P01-session-disabled.
  const foreignCancel = engine.run("cancel", { id: reqId }, { machine: "test-host", session: "other-session" });
  assert.equal(foreignCancel.code, EXIT.NOT_ALLOWED);
  assert.equal(foreignCancel.rule, undefined);
  const shownBeforeReload = engine.run("show", { id: reqId }, actor);
  store.close();

  // Reopen and replay on a fresh Engine to verify projected state matches cleanly.
  const store2 = new EventStore(dir);
  store2.open();
  const engine2 = new Engine(store2, () => new Date("2026-12-30T00:00:00.000Z"));
  engine2.load();
  assert.deepEqual(engine2.run("show", { id: reqId }, actor), shownBeforeReload);
  store2.close();

  // A previously flushed legacy runtime card still replays cleanly through load().
  const flushedDir = mkdtempSync(path.join(tmpdir(), "utp-engine-flushed-legacy-"));
  const flushedStore = new EventStore(flushedDir);
  flushedStore.open();
  flushedStore.append({
    type: "request.asked",
    at: askedAt,
    actor,
    data: { id: reqId, revision: 1, basis: {}, review_id: reviewId, owner: actor },
    result: { code: EXIT.OK, id: reqId, revision: 1, review_id: reviewId },
  }, { body: legacyRuntimeCard });
  flushedStore.append({
    type: "review.flushed",
    at: "2026-12-29T20:01:00.000Z",
    actor,
    data: { review_id: reviewId, default_notices: [], view: "auto" },
    result: { code: EXIT.OK, review_id: reviewId, items: [`${reqId}@1`], route: "review-page", view: "auto" },
  });
  flushedStore.close();
  const flushedStore2 = new EventStore(flushedDir);
  flushedStore2.open();
  const replayed = new Engine(flushedStore2, () => new Date("2026-12-30T00:00:00.000Z"));
  replayed.load();
  const shownReview = replayed.run("show", { id: reviewId }, actor);
  assert.equal(shownReview.code, EXIT.OK);
  assert.equal((shownReview.review as { status: string }).status, "prepared");
  flushedStore2.close();
});

test("P01 spelling table and session-keyed disable records match exact contract", () => {
  const home = mkdtempSync(path.join(tmpdir(), "utp-p01-unit-"));
  const sid = randomUUID();
  const now = Date.parse("2026-12-31T21:00:00.000Z");

  // Unset, empty, and "0" are off.
  for (const val of [undefined, "", "0"]) {
    const env: NodeJS.ProcessEnv = val === undefined ? { UTP_SESSION: sid } : { UTP_SESSION: sid, UTP_DISABLED: val };
    assert.equal(checkSessionDisabled(now, env, home), undefined);
  }
  // Exact "1" is on with sanitized reason.
  const envOn = checkSessionDisabled(now, { UTP_SESSION: sid, UTP_DISABLED: "1", UTP_DISABLE_REASON: "  in\tsession\nonly  " }, home);
  assert.equal(envOn?.code, EXIT.NOT_ALLOWED);
  assert.equal(envOn?.rule, "P01-session-disabled");
  assert.equal(envOn?.suggested_lane, "session_chat");
  assert.equal(envOn?.reason, "in session only");

  // Any other value refuses with P01-invalid-disable-config.
  for (const bad of ["true", "yes", " 1 ", "false", "2", "on"]) {
    const res = checkSessionDisabled(now, { UTP_SESSION: sid, UTP_DISABLED: bad }, home);
    assert.equal(res?.code, EXIT.NOT_ALLOWED, `expected refusal for UTP_DISABLED=${JSON.stringify(bad)}`);
    assert.equal(res?.rule, "P01-invalid-disable-config");
    assert.equal(res?.suggested_lane, "session_chat");
  }

  // Session-keyed disable record applies only to matching non-default session while unexpired.
  const recFile = sessionDisableFile(sid, home);
  mkdirSync(path.dirname(recFile), { recursive: true });
  writeFileSync(recFile, JSON.stringify({
    version: 1,
    disabled_until: "2026-12-31T22:00:00.000Z",
    reason: "Operator asked to keep it in session.",
    updated_at: "2026-12-31T21:00:00.000Z",
  }));

  // Works for Claude (UTP_SESSION), Codex (CODEX_THREAD_ID), and Antigravity (ANTIGRAVITY_CONVERSATION_ID).
  for (const env of [
    { UTP_SESSION: sid },
    { CODEX_THREAD_ID: sid },
    { ANTIGRAVITY_CONVERSATION_ID: sid },
  ]) {
    const res = checkSessionDisabled(now, env, home);
    assert.equal(res?.code, EXIT.NOT_ALLOWED);
    assert.equal(res?.rule, "P01-session-disabled");
    assert.equal(res?.suggested_lane, "session_chat");
    assert.equal(res?.source, "session_record");
  }
  // Unresolved / default session ignores disable records.
  assert.equal(checkSessionDisabled(now, { CODEX_THREAD_ID: sid, ANTIGRAVITY_CONVERSATION_ID: randomUUID() }, home), undefined);
  assert.equal(checkSessionDisabled(now, {}, home), undefined);
  // Different session is unaffected.
  assert.equal(checkSessionDisabled(now, { UTP_SESSION: randomUUID() }, home), undefined);
  // Expired record is ignored.
  assert.equal(checkSessionDisabled(Date.parse("2026-12-31T22:00:01.000Z"), { UTP_SESSION: sid }, home), undefined);

  // BOM-prefixed record is honored on Windows.
  writeFileSync(recFile, "\uFEFF" + JSON.stringify({
    version: 1,
    disabled_until: "2026-12-31T22:00:00.000Z",
    reason: "BOM record",
  }));
  const bomRes = checkSessionDisabled(now, { UTP_SESSION: sid }, home);
  assert.equal(bomRes?.code, EXIT.NOT_ALLOWED);
  assert.equal(bomRes?.rule, "P01-session-disabled");
  assert.equal(bomRes?.reason, "BOM record");

  // Corrupt or missing disabled_until record fails closed with P01-invalid-disable-config.
  for (const broken of ["{not-json", JSON.stringify({ version: 1, disabled_until: "not-a-date" })]) {
    writeFileSync(recFile, broken);
    const errRes = checkSessionDisabled(now, { UTP_SESSION: sid }, home);
    assert.equal(errRes?.code, EXIT.NOT_ALLOWED);
    assert.equal(errRes?.rule, "P01-invalid-disable-config");
    assert.equal(errRes?.suggested_lane, "session_chat");
  }
});

test("CLI P01 guards write verbs before I/O, allows reads/completion, and stops child flush of parent stage", async () => {
  const data = mkdtempSync(path.join(tmpdir(), "utp-p01-srv-"));
  const home = mkdtempSync(path.join(tmpdir(), "utp-p01-home-"));
  const cwd = repo();
  const svc = await startServer({ dataDir: data, port: 0 });
  const sid = randomUUID();
  const baseEnv = { UTP_SESSION: sid };

  try {
    assert.equal((await utp(["connect", svc.url], { cwd, home, input: createToken(data, "workstation"), env: baseEnv })).code, 0);
    assert.equal((await utp(["init", "--json"], { cwd, home, env: baseEnv })).code, 0);

    const cardPath = path.join(cwd, "card.json");
    writeFileSync(cardPath, JSON.stringify(validChoose()));
    const decisionPath = path.join(cwd, "decision.json");
    writeFileSync(decisionPath, JSON.stringify({ level: 2, body: validChoose() }));
    const batchPath = path.join(cwd, "batch.json");
    writeFileSync(batchPath, JSON.stringify({
      review: {
        intent: { asked: "Pick cache.", doing: "Compare strategies.", scope_delta: "none" },
        requests: [validChoose()],
      },
    }));

    // Parent stages one review cleanly (no flush yet).
    const staged = await utp(["stage", batchPath, "--json"], { cwd, home, env: baseEnv });
    assert.equal(staged.code, 0, staged.stderr + staged.stdout);
    const stagedJson = JSON.parse(staged.stdout);
    assert.equal(stagedJson.flushed, false);
    const reviewId = stagedJson.review_id as string;
    const reqId = (stagedJson.items[0] as string).split("@")[0]!;

    // Child with UTP_DISABLED=1 tries to flush the parent's staged review -> refused with exit 19, nothing published.
    const childEnv = { UTP_SESSION: sid, UTP_DISABLED: "1", UTP_DISABLE_REASON: "Supervised review; keep in session" };
    const blockedFlush = await utp(["flush", reviewId, "--json"], { cwd, home, env: childEnv });
    assert.equal(blockedFlush.code, EXIT.NOT_ALLOWED);
    const flushBody = JSON.parse(blockedFlush.stdout);
    assert.equal(flushBody.rule, "P01-session-disabled");
    assert.equal(flushBody.suggested_lane, "session_chat");

    // Verify review is still open (NOT prepared/published).
    const shown = await utp(["show", reviewId, "--json"], { cwd, home, env: childEnv });
    assert.equal(shown.code, 0, shown.stderr + shown.stdout);
    assert.equal(JSON.parse(shown.stdout).review.status, "open");

    // All 6 guarded write verbs (7 invocations including stage --flush) refused before I/O.
    const writeCalls = [
      ["ask", "nonexistent.json", "--json"],
      ["decide", "nonexistent.json", "--json"],
      ["stage", "nonexistent.json", "--json"],
      ["stage", "nonexistent.json", "--flush", "--json"],
      ["flush", "--json"],
      ["revise", reqId, "nonexistent.json", "--json"],
      ["follow-up", reviewId, `${reqId}@1`, "--json"],
    ];
    for (const args of writeCalls) {
      const r = await utp(args, { cwd, home, env: childEnv });
      assert.equal(r.code, EXIT.NOT_ALLOWED, `expected exit 19 for ${args.join(" ")}, got ${r.code}: ${r.stdout} ${r.stderr}`);
      const parsed = JSON.parse(r.stdout);
      assert.equal(parsed.rule, "P01-session-disabled");
      assert.equal(parsed.suggested_lane, "session_chat");
    }

    // Closeout under UTP_DISABLED=1 keeps parent queued notices undelivered.
    const noticePath = path.join(cwd, "notice.json");
    writeFileSync(noticePath, JSON.stringify({
      kind: "notice",
      question: "Switched the export layout to keep wide columns aligned",
      why_now: "Downstream scripts see the aligned column widths.",
      stakes: { reversibility: "easy" },
      level: 1,
      level_reason: "Informational layout notice.",
    }));
    assert.equal((await utp(["ask", noticePath, "--json"], { cwd, home, env: baseEnv })).code, 0);
    const closeoutPath = path.join(cwd, "closeout.json");
    writeFileSync(closeoutPath, JSON.stringify({
      goals: [{ id: "g1", goal: "Checked output.", coverage: "covered", evidence: EVIDENCE }],
    }));
    const coRes = await utp(["closeout", closeoutPath, "--json"], { cwd, home, env: childEnv });
    assert.equal(coRes.code, 0, coRes.stderr + coRes.stdout);
    const coJson = JSON.parse(coRes.stdout);
    assert.equal(coJson.notices_kept_by_opt_out, true);
    const statusAfterCloseout = JSON.parse((await utp(["status", "--json"], { cwd, home, env: childEnv })).stdout);
    assert.ok(statusAfterCloseout.requests.some((r: { kind: string; status: string }) => r.kind === "notice" && r.status === "queued"));

    // Ask with durable request_intent returns downgrade advice in JSON output.
    const intentCardPath = path.join(cwd, "intent-card.json");
    writeFileSync(intentCardPath, JSON.stringify(durableApprove(
      "Approve running this shell command for the production deployment?",
      "run shell command",
      "production-cluster",
      { request_intent: "deployment" },
    )));
    const intentAsk = await utp(["ask", intentCardPath, "--json"], { cwd, home, env: baseEnv });
    assert.equal(intentAsk.code, 0, intentAsk.stderr + intentAsk.stdout);
    const intentAskJson = JSON.parse(intentAsk.stdout);
    assert.ok(Array.isArray(intentAskJson.advice) && intentAskJson.advice.some((a: { rule: string }) => a.rule === "S34-native-permission"));

    // Allowed verbs stay available under UTP_DISABLED=1.
    for (const args of [
      ["new", "choose"],
      ["check", cardPath, "--json"],
      ["status", "--json"],
      ["pins", "--json"],
      ["log", "--json"],
      ["history", "--json"],
      ["resume", "--json"],
      ["cancel", reqId, "--json"],
    ]) {
      const r = await utp(args, { cwd, home, env: childEnv });
      assert.equal(r.code, 0, `expected exit 0 for allowed verb ${args.join(" ")}, got ${r.code}: ${r.stdout} ${r.stderr}`);
    }

    // Stage preflights the whole batch before the first write (card 1 valid, card 2 S34 -> request count unchanged).
    const beforeBadStage = JSON.parse((await utp(["status", "--json"], { cwd, home, env: baseEnv })).stdout);
    const badBatchPath = path.join(cwd, "bad-batch.json");
    writeFileSync(badBatchPath, JSON.stringify({
      review: {
        intent: { asked: "Test preflight.", doing: "Verify atomic check.", scope_delta: "none" },
        requests: [
          validChoose({ question: "Which cache format should we use?" }),
          durableApprove("Approve running this shell command?", "run shell command", "local-repo"),
        ],
      },
    }));
    const badStage = await utp(["stage", badBatchPath, "--json"], { cwd, home, env: baseEnv });
    assert.equal(badStage.code, EXIT.CHECK_FAILED);
    const badStageJson = JSON.parse(badStage.stdout);
    assert.ok(badStageJson.failures.some((f: { rule: string }) => f.rule === "S34-native-permission"));
    const afterBadStage = JSON.parse((await utp(["status", "--json"], { cwd, home, env: baseEnv })).stdout);
    assert.equal(afterBadStage.requests.length, beforeBadStage.requests.length, "first valid card must not be written when card 2 fails preflight");
  } finally {
    await svc.close();
  }
});
