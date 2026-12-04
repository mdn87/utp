import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./support/tmp.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine } from "../src/core/engine.js";
import { handleReviewerInbox, inboxLabel } from "../src/server/reviewer-inbox.js";
import { ReviewPages } from "../src/server/review-page.js";
import { handleHistory } from "../src/server/history-page.js";
import { putAttachment } from "../src/server/attachments.js";
import { Service, type ProjectInfo } from "../src/server/service.js";

const project = (fields: Partial<ProjectInfo>): ProjectInfo =>
  ({ id: "prj-0123456789ab", created_at: "2026-01-01T00:00:00.000Z", ...fields });
const hash = "3f9a1c0b7d2e4f6a8b9c0d1e2f3a4b5c6d7e8f90";

test("protected history replays the saved goal, file and batch duration without changing the answer", async t => {
  const service = new Service(mkdtempSync(path.join(tmpdir(), "utp-history-evidence-")));
  t.after(() => service.close());
  const actor = { machine: "fixture", session: "sample-review" };
  const id = (service.global("project.create", { name: "Sample receipt" }, actor)!.project as ProjectInfo).id;
  const engine = service.engine(id) as Engine;
  const sample = "The receipt appeared once.";
  const exhibit = "<!doctype html><title>Receipt flow</title><details><summary>Send</summary>Receipt arrives</details>";
  const file = putAttachment(service.storesDir, id, { name: "flow.html", data: Buffer.from(exhibit).toString("base64") });
  const upload = putAttachment(service.storesDir, id, { name: "signed excerpt.txt", data: Buffer.from(sample).toString("base64") });
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFLsAAAAASUVORK5CYII=";
  const card = engine.run("ask", { body: { kind: "accept", question: "Can you tell it arrived?", why_now: "A partial answer changes the wording.",
    artifact: { title: "Receipt flow", format: "prototype", source: file.source, revision: "v3", generated_at: "2026-10-12T12:00:00Z" },
    previews: [{ label: "Receipt copy", text: "Your message arrived." }, { label: "Receipt screenshot", media_type: "image/png", data: pixel }],
    level: 2, level_reason: "The reader judges the message.", stakes: { reversibility: "easy" }, goals: [{ id: "receipt",
      goal: "I can leave the page.", coverage: "covered", evidence: [{ kind: "observed", claim: "One confirmation appeared.",
        source: upload.source, date: "2026-10-12" }] }] } }, actor);
  assert.equal(card.code, 0, card.message);
  const review = engine.run("flush", {}, actor).review_id;
  const pages = new ReviewPages(new URL("https://reviews.example.test"), service, Date.now, true);
  const opened = pages.prepare(id, actor, review, true);
  const visit = async (url: string, headers: Record<string, string> = {}, form?: URLSearchParams) => {
    let status = 0;
    let body = "";
    let meta: Record<string, string> = {};
    const response = { writeHead(code: number, fields: Record<string, string>) { status = code; meta = fields; },
      end(content: string | Buffer) { body = content.toString(); } } as unknown as ServerResponse;
    const request = { url, method: form ? "POST" : "GET", headers: { host: pages.origin.host, ...headers } } as IncomingMessage;
    await handleReviewerInbox(request, response, service, pages, async () => form?.toString());
    return { status, body, meta };
  };
  const target = new URL(String(opened.url)).pathname;
  const pending = engine.run("show", { id: review }, actor).review;
  assert.match((await visit("/")).body, /href="\/formats"/);
  const gallery = await visit("/formats");
  assert.equal(gallery.status, 200);
  assert.match(gallery.meta["content-security-policy"]!, /sandbox allow-scripts allow-downloads;/);
  for (const format of ["plan", "code-review", "design", "prototype", "diagram", "deck", "research", "report", "editor"]) {
    assert.ok(gallery.body.includes(`data-download="${format}"`));
  }
  assert.equal((await visit("/formats", { host: "elsewhere.invalid" })).status, 403);
  assert.deepEqual(engine.run("show", { id: review }, actor).review, pending);
  const presented = await visit(target);
  const token = /name="presentation" value="([\w-]+)"/.exec(presented.body)![1]!;
  const saved = await visit(target, { cookie: presented.meta["set-cookie"]!.split(";")[0]!, origin: pages.origin.origin,
    "content-type": "application/x-www-form-urlencoded" }, new URLSearchParams({ presentation: token, "item-0-0": "accepted" }));
  assert.equal(saved.status, 200);
  assert.match(saved.body, /Answers saved/);
  const before = engine.run("show", { id: review }, actor).review;
  const historyPath = `/history/${id}/${review}`;
  const receipt = await visit(historyPath);
  assert.equal(receipt.status, 200);
  const artifact = `${historyPath}/evidence/${card.id}@1/artifact`;
  assert.ok(receipt.body.includes(artifact));
  assert.doesNotMatch(receipt.body, /data-add-export>|\<summary\>Send/);
  assert.match((await visit(artifact)).meta["content-disposition"]!, /attachment/);
  const frame = await visit(artifact, { "sec-fetch-dest": "iframe" });
  assert.match(frame.body, /data:text\/html;charset=utf-8;base64,/);
  assert.equal((await visit(artifact)).body, exhibit);
  assert.match(frame.meta["content-security-policy"]!, /sandbox allow-scripts;/);
  assert.equal((await visit(artifact.replace("@1", "@2"))).status, 404);
  for (const value of ["I can leave the page.", "One confirmation appeared.", "signed excerpt.txt", "including interruptions", "accepted",
    "Your message arrived.", "Receipt screenshot"]) {
    assert.ok(receipt.body.includes(value), value);
  }
  const evidence = `${historyPath}/evidence/${card.id}@1/0/0`;
  assert.ok(receipt.body.includes(evidence));
  assert.equal((await visit(evidence)).body, sample);
  assert.equal((await visit(evidence, { host: "elsewhere.invalid" })).status, 403);
  assert.equal((await visit(evidence.replace("@1", "@2"))).status, 404);
  const previewPath = `${historyPath}/preview/${card.id}@1/1`;
  assert.ok(receipt.body.includes(previewPath) && !receipt.body.includes(pixel));
  assert.equal((await visit(previewPath)).meta["content-type"], "image/png");
  assert.equal((await visit(previewPath.replace("@1", "@2"))).status, 404);
  assert.equal((await visit(evidence, {}, new URLSearchParams())).status, 404);
  assert.deepEqual(engine.run("show", { id: review }, actor).review, before);

  const handoff = engine.run("ask", { body: { kind: "handoff", question: "Can you inspect the printed receipt?",
    why_now: "The next print run needs the observed wording.", level: 2, level_reason: "The person has the paper.",
    stakes: { reversibility: "easy" }, previews: [{ label: "Receipt sample", media_type: "image/png", data: pixel }],
    steps: [{ id: "read", actor: "Reader", machine: "Print desk", shell: "Paper", command: "Read the bottom line.",
      expected_result: "The total is visible", tested: false, why_person: "Only the reader has the original." }],
    evidence: [{ claim: "Original wording", kind: "observed", source: upload.source, date: "2026-10-12" }] } }, actor);
  assert.equal(handoff.code, 0);
  assert.equal(engine.run("flush", { review: handoff.review_id }, actor).code, 0);
  const handoffPath = `/history/${id}/${handoff.review_id}`;
  const history = await visit(handoffPath);
  assert.equal(history.status, 200);
  for (const text of ["Print desk", "Read the bottom line.", "The total is visible", "Only the reader has the original."]) {
    assert.ok(history.body.includes(text), text);
  }
  const ref = handoff.id + "@1";
  assert.ok(history.body.includes(`${handoffPath}/preview/${ref}/0`));
  assert.equal((await visit(`${handoffPath}/preview/${ref}/0`)).meta["content-type"], "image/png");
  assert.equal((await visit(`${handoffPath}/evidence/${ref}/0`)).body, sample);

});

test("protected history reopens anonymous choose evidence by its pinned revision", async t => {
  const service = new Service(mkdtempSync(path.join(tmpdir(), "utp-history-comparison-")));
  t.after(() => service.close());
  const actor = { machine: "fixture", session: "comparison-history" };
  const id = (service.global("project.create", { name: "Comparison" }, actor)!.project as ProjectInfo).id;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFLsAAAAASUVORK5CYII=";
  const upload = putAttachment(service.storesDir, id, { name: "anonymous.png", data: png });
  const engine = service.engine(id) as Engine;
  const card = engine.run("ask", { body: { kind: "choose", category: "approach", question: "Which anonymous candidate?",
    why_now: "The comparison needs a choice.", options: [{ id: "a", label: "A", consequence: "Use A." }, { id: "b", label: "B", consequence: "Use B." }],
    evidence: [{ claim: "Candidate A", kind: "observed", source: String(upload.source), date: "2026-12-03" }],
    stakes: { reversibility: "easy" }, level: 2, level_reason: "Easy to change." } }, actor);
  const review = engine.run("flush", {}, actor).review_id as string;
  assert.equal(engine.run("presented", { review, channel: "fixture" }, actor).code, 0);
  assert.equal(engine.run("answer", { id: card.id, value: "a", channel: "fixture" }, actor).code, 0);
  const pages = new ReviewPages(new URL("https://reviews.example.test"), service, Date.now, true);
  let status = 0, html = "";
  const response = { writeHead(code: number) { status = code; }, end(content: string | Buffer) { html = content.toString(); } } as unknown as ServerResponse;
  await handleHistory({ url: `/history/${id}/${review}`, method: "GET", headers: { host: pages.origin.host } } as IncomingMessage,
    response, service, pages, async () => undefined, actor, () => "Comparison");
  const evidence = `/history/${id}/${review}/evidence/${card.id}@1/0`;
  assert.equal(status, 200);
  assert.ok(html.includes(evidence));
  let file = "";
  const fileResponse = { writeHead(code: number) { status = code; }, end(content: string | Buffer) { file = content.toString(); } } as unknown as ServerResponse;
  await handleHistory({ url: evidence, method: "GET", headers: { host: pages.origin.host } } as IncomingMessage,
    fileResponse, service, pages, async () => undefined, actor, () => "Comparison");
  assert.equal(status, 200);
  assert.equal(file, Buffer.from(png, "base64").toString());
});

test("old metadata named after a detached commit hash shows the repository basename", () => {
  for (const name of [hash, hash.toUpperCase(), "a".repeat(40), "a".repeat(64)]) {
    assert.equal(inboxLabel(project({ name, remote: "git.example.test/sample-org/sample-repo" })), "sample-repo");
  }
  assert.equal(inboxLabel(project({ remote: "git.example.test/sample-org/sample-repo" })), "sample-repo");
});

test("meaningful explicit names are kept as written", () => {
  for (const name of ["Sample Project", "sample-repo", "defaced", "release 2", "v1.2.3", "dead1234"]) {
    assert.equal(inboxLabel(project({ name, remote: "git.example.test/sample-org/other-repo" })), name);
  }
});

test("unsafe remote shapes never leak URLs, credentials or query strings", () => {
  const unsafe = [
    "https://user:s3cret-token@git.example.test/sample-org/sample-repo.git?access_token=abc123#frag",
    "ssh://git@git.example.test:2222/sample-org/sample-repo.git",
    "git.example.test:sample-org/sample-repo.git/",
    "git.example.test/sample-org/sample-repo?token=xyz",
    "C:\\repos\\sample-repo",
  ];
  for (const remote of unsafe) {
    const label = inboxLabel(project({ name: hash, remote }));
    assert.equal(label, "sample-repo", remote);
    assert.doesNotMatch(label, /[:@?#=/\\]|s3cret|token|example/);
  }
});

test("a readable fallback replaces a hash when no safe basename exists", () => {
  const remotes = [undefined, "", "git.example.test", "https://git.example.test/?token=abc", "https://git.example.test:8443",
    "git.example.test/org/" + hash,
    "git.example.test/org/%2e%2e", "git.example.test/org/..", "git.example.test/org/" + "x".repeat(200)];
  for (const remote of remotes) {
    const label = inboxLabel(project({ name: hash, ...(remote === undefined ? {} : { remote }) }));
    assert.equal(label, "Unnamed project", String(remote));
  }
  assert.equal(inboxLabel(project({})), "Unnamed project");
});

test("the inbox page renders safe headings for old hash-named metadata without changing stored project data", async (t) => {
  const service = new Service(mkdtempSync(path.join(tmpdir(), "utp-inbox-label-")));
  t.after(() => service.close());
  const actor = { machine: "laptop", session: "sample-session" };
  const create = (name: string) => (service.global("project.create", { remote: "git.example.test/sample-org/placeholder", name }, actor)!
    .project as ProjectInfo).id;
  const old = create(hash);
  const named = create("Sample Project");
  const oldFile = path.join(service.storesDir, old, "project.json");
  const stored = { id: old, created_at: "2026-01-01T00:00:00.000Z", name: hash,
    remote: "https://user:s3cret-token@git.example.test/sample-org/sample-repo.git?access_token=abc123" };
  writeFileSync(oldFile, JSON.stringify(stored, null, 2) + "\n");
  const before = readFileSync(oldFile, "utf8");
  for (const id of [old, named]) {
    const engine = service.engine(id) as Engine;
    engine.run("ask", { body: {
      kind: "choose", category: "approach", question: `Which sample for ${id}?`, why_now: "A sample step needs one.",
      options: [{ id: "a", label: "First", consequence: "Uses the first." }, { id: "b", label: "Second", consequence: "Uses the second." }],
      stakes: { reversibility: "easy" }, level: 2, level_reason: "Easy to switch later.",
    } }, actor);
    engine.run("flush", {}, actor);
  }
  let html = "";
  let status = 0;
  const res = { writeHead: (code: number) => { status = code; return res; }, end: (text?: string) => { html += text ?? ""; } };
  const pages = { origin: new URL("https://reviews.example.test") } as ReviewPages;
  const req = { url: "/", method: "GET", headers: { host: "reviews.example.test" } } as IncomingMessage;
  await handleReviewerInbox(req, res as unknown as ServerResponse, service, pages, async () => undefined);
  assert.equal(status, 200);
  const headings = [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]).sort();
  assert.deepEqual(headings, ["Sample Project", "sample-repo"]);
  assert.doesNotMatch(html, new RegExp(`${hash}|s3cret|access_token|git\\.example\\.test`));
  assert(html.includes(`/open/${old}/`) && html.includes(`/open/${named}/`));
  assert.equal(readFileSync(oldFile, "utf8"), before);
  assert.deepEqual(service.projects().find((p) => p.id === old), stored);
});
