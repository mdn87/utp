import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtempSync } from "./support/tmp.js";
import { createServer, get, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { call, CliError, type ClientConfig } from "../src/cli/client.js";
import { startServer, type RunningService, type ServeOptions } from "../src/server/http.js";
import { createToken } from "../src/server/tokens.js";
import type { OpResult, RequestBody } from "../src/core/types.js";

const body = (question = "Which parser should the import use?"): RequestBody => ({
  kind: "choose", category: "approach", question, why_now: "The import step needs one.",
  options: [
    { id: "a", label: "Strict", consequence: "Bad rows stop the import." },
    { id: "b", label: "Lenient", consequence: "Bad rows are skipped and listed." },
  ],
  stakes: { reversibility: "easy" }, level: 2, level_reason: "Easy to switch later.",
});

test("an authenticated agent can attach a file independently of a review and retry the same bytes", async () => {
  const s = await service();
  try {
    const payload = { op: "attachment.put", project: s.project, args: { name: "phone proof.txt", data: Buffer.from("one receipt").toString("base64") } };
    const upload = async (token: string, data = payload) => fetch(s.svc.url + "/v1/attachment", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(data),
    });
    assert.equal((await upload("invalid")).status, 401);
    const first = await (await upload(s.agentCfg.token)).json() as OpResult;
    assert.equal(first.code, 0);
    assert.match(String(first.source), /^utp-attachment:[0-9a-f]{64}\/phone%20proof\.txt$/);
    const twice = await (await upload(s.agentCfg.token)).json() as OpResult;
    assert.equal(twice.source, first.source);
    assert.equal((await (await upload(s.agentCfg.token, { ...payload, project: "prj-000000000000" })).json() as OpResult).code, 40);
    for (const name of ["../outside.txt", "folder/file.png", "program.js"]) {
      assert.notEqual((await (await upload(s.agentCfg.token, { ...payload, args: { ...payload.args, name } })).json() as OpResult).code, 0);
    }
    const diagram = { format: "diagram", title: "Import flow", source: "utp-attachment:" + "0".repeat(64) + "/flow.html",
      revision: "import-v1", generated_at: "2026-10-12T12:00:00Z" };
    const absent = await s.agent("ask", { body: { ...body(), artifact: diagram } });
    assert.equal(absent.code, 20);
    assert.match(JSON.stringify(absent.failures), /Attach the HTML in this project/);
    const html = await s.agent("attachment.put", { name: "flow.html", data: Buffer.from("<p>Import flow</p>").toString("base64") });
    assert.equal(html.code, 0);
    assert.equal((await s.agent("ask", { body: { ...body(), artifact: { ...diagram, source: html.source } } })).code, 0);
    const large = Buffer.alloc(1100 * 1024, 12);
    const concurrent = await Promise.all([1, 2].map(() => s.agent("attachment.put", { name: "sample.wav", data: large.toString("base64") })));
    assert.ok(concurrent.every(row => row.code === 0 && row.bytes === large.length && row.source === concurrent[0]!.source));
    const tooBig = { ...payload, args: { name: "large.txt", data: Buffer.alloc(8 * 1024 * 1024 + 4096).toString("base64") } };
    assert.equal((await upload(s.agentCfg.token, tooBig)).status, 413);
    const normal = await fetch(s.svc.url + "/v1/op", { method: "POST", headers: { authorization: `Bearer ${s.agentCfg.token}` },
      body: JSON.stringify({ op: "ping", args: { sample: large.toString("base64") } }) });
    assert.equal(normal.status, 413);
  } finally { await s.svc.close(); }
});

test("an evidence file requires the bound review, exact card revision, goal and producing project", async () => {
  const s = await service();
  try {
    const sample = "The receipt appeared once.";
    const upload = await s.agent("attachment.put", { name: "trial.txt", data: Buffer.from(sample).toString("base64") });
    const input: RequestBody = { kind: "accept", question: "Does this receipt explain delivery?", why_now: "A partial answer calls for a clearer receipt.",
      level: 2, level_reason: "The reader judges the message.", stakes: { reversibility: "easy" },
      goals: [{ id: "delivery", goal: "I can tell it was sent.", coverage: "partly_covered", evidence: [
        { claim: "The text appeared after sending.", kind: "observed", source: String(upload.source), date: "2026-10-12" }] }] };
    const open = async (project: string) => {
      const asAgent = (op: string, args: Record<string, unknown> = {}) => call(op, args, { config: s.agentCfg, project });
      const card = await asAgent("ask", { body: input });
      assert.equal(card.code, 0, card.message);
      const review = (await asAgent("flush")).review_id;
      const url = String((await asAgent("review-page.prepare", { review })).url);
      const file = `${url}/evidence/${card.id}@1/0/0`;
      assert.equal((await fetch(file)).status, 403);
      const page = await fetch(url);
      const html = await page.text();
      assert.ok(html.includes(new URL(file).pathname));
      assert.ok(!html.includes(Buffer.from(sample).toString("base64")));
      const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
      return { card, file, cookie };
    };
    const { card, file, cookie } = await open(s.project);
    const fetched = await fetch(file, { headers: { cookie } });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "no-store");
    assert.match(fetched.headers.get("content-security-policy")!, /sandbox/);
    assert.equal(await fetched.text(), sample);
    for (const other of [file.replace("@1", "@2"), file.replace("R-", "R-unlisted-"), file.replace("/0/0", "/1/0")]) {
      assert.equal((await fetch(other, { headers: { cookie } })).status, 404);
    }
    assert.equal((await fetch(file, { method: "POST", headers: { cookie } })).status, 403);
    const second = (await call("project.create", { name: "Separate project" }, { config: s.agentCfg })).project as { id: string };
    const isolated = await open(second.id);
    assert.equal((await fetch(isolated.file, { headers: { cookie: isolated.cookie } })).status, 404);
    assert.equal((await s.agent("revise", { id: card.id, body: { ...input, question: "Is the revised receipt clear?" } })).code, 0);
    assert.equal((await fetch(file, { headers: { cookie } })).status, 409);
  } finally { await s.svc.close(); }
});

test("anonymous choose evidence compares protected media and reopens from history", async () => {
  const s = await service();
  try {
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFLsAAAAASUVORK5CYII=", "base64");
    const video = Buffer.from("synthetic MP4 evidence");
    const archive = Buffer.from("synthetic ZIP evidence");
    const uploads = await Promise.all([
      s.agent("attachment.put", { name: "candidate-a.png", data: image.toString("base64") }),
      s.agent("attachment.put", { name: "candidate-b.mp4", data: video.toString("base64") }),
      s.agent("attachment.put", { name: "supporting.zip", data: archive.toString("base64") }),
    ]);
    assert.ok(uploads.every(upload => upload.code === 0));
    const card = await s.agent("ask", { body: { ...body("Which anonymous result should ship?"), evidence: [
      { claim: "Candidate A", kind: "observed", source: String(uploads[0]!.source), date: "2026-12-03" },
      { claim: "Candidate B", kind: "observed", source: String(uploads[1]!.source), date: "2026-12-03" },
      { claim: "Supporting archive", kind: "observed", source: String(uploads[2]!.source), date: "2026-12-03" },
      { claim: "Original build receipt", kind: "observed", source: "records/build.txt", date: "2026-12-03" },
    ] } });
    const review = (await s.agent("flush")).review_id as string;
    const pageUrl = String((await s.agent("review-page.prepare", { review })).url);
    const page = await fetch(pageUrl);
    const html = await page.text();
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const cardRef = `${card.id}@1`;
    const imageUrl = `${pageUrl}/evidence/${cardRef}/0`;
    const videoUrl = `${pageUrl}/evidence/${cardRef}/1`;
    const zipUrl = `${pageUrl}/evidence/${cardRef}/2`;
    const pagePath = new URL(pageUrl).pathname;
    assert.match(html, /class="attachment-comparison compare"/);
    assert.match(html, /Candidate A/);
    assert.match(html, /Candidate B/);
    assert.match(html, /records\/build\.txt/);
    assert.ok(html.includes(`${pagePath}/evidence/${cardRef}/0`) && html.includes(`${pagePath}/evidence/${cardRef}/1`) && html.includes(`${pagePath}/evidence/${cardRef}/2`));
    assert.ok(!html.includes("candidate-a.png") && !html.includes("candidate-b.mp4"));
    assert.equal((await fetch(imageUrl, { headers: { cookie } })).headers.get("content-type"), "image/png");
    assert.equal(await (await fetch(videoUrl, { headers: { cookie } })).text(), video.toString());
    const zip = await fetch(zipUrl, { headers: { cookie } });
    assert.equal(zip.headers.get("content-disposition")?.startsWith("attachment;"), true);
    assert.equal((await fetch(`${pageUrl}/evidence/${cardRef}/3`, { headers: { cookie } })).status, 404);
    assert.equal((await fetch(`${pageUrl}/evidence/${card.id}@2/0`, { headers: { cookie } })).status, 404);
    const presentation = /name="presentation" value="([\w-]+)"/.exec(html)![1]!;
    const saved = await fetch(pageUrl, { method: "POST", headers: { cookie, origin: s.svc.url,
      "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ presentation, "choice-0": "a" }) });
    assert.equal(saved.status, 200);
  } finally { await s.svc.close(); }
});

test("a frozen choice accepts one verified option and preserves the first note", async () => {
  const s = await service();
  try {
    const base = body();
    const card = { ...base, category: "design", level: 3, stakes: { reversibility: "one_way" }, sealed_ballot: { note_limit: 8 } };
    assert.notEqual((await s.agent("ask", { body: { ...card, level: 2 } })).code, 0);
    const issued = await s.agent("ask", { body: card });
    assert.equal(issued.code, 0);
    const ref = `${issued.id}@1`;
    const prepared = await s.agent("flush", { review: issued.review_id });
    assert.equal(prepared.route, "review-page");
    await s.agent("presented", { review: issued.review_id, channel: "terminal-review" });
    const send = (args: Record<string, unknown>) => s.agent("answer", { id: ref, value: "a", channel: "terminal-review", ...args });
    assert.notEqual((await send({ channel: "cli" })).code, 0);
    assert.notEqual((await send({ note: "longer than eight" })).code, 0);
    assert.equal((await send({ note: "first" })).code, 0);
    assert.equal((await send({ note: "first" })).code, 0);
    assert.notEqual((await send({ value: "b" })).code, 0);
    assert.notEqual((await s.agent("edit", { id: ref, channel: "terminal-review", withdraw: true })).code, 0);
    const saved = (await s.agent("show", { id: ref })).request as { answer: { value: string; note: string } };
    assert.equal(saved.answer.value, "a");
    assert.equal(saved.answer.note, "first");
  } finally { await s.svc.close(); }
});


async function service(dataDir = mkdtempSync(path.join(tmpdir(), "utp-svc-")), options?: Partial<ServeOptions>) {
  const svc: RunningService = await startServer({ dataDir, port: 0, maxWaitMs: 10_000, recheckMs: 200, ...options });
  const agent: ClientConfig = { server: svc.url, token: createToken(dataDir, "laptop") };
  const person: ClientConfig = { server: svc.url, token: createToken(dataDir, "desk") };
  const project = ((await call("project.create", { remote: "git@github.com:someone/thing.git" }, { config: agent })).project as { id: string }).id;
  const as = (config: ClientConfig) => (op: string, args: Record<string, unknown> = {}, timeoutMs?: number) =>
    call(op, args, { config, project, timeoutMs });
  return { svc, dataDir, project, agent: as(agent), person: as(person), agentCfg: agent };
}

test("one attention item serves a review across retries and restart, and notices alone stay silent", async () => {
  const accepted = new Map<string, Record<string, unknown>>();
  let attempts = 0;
  let allowAck = false;
  const receiver = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk.toString();
    const event = JSON.parse(text) as Record<string, unknown>;
    attempts++;
    accepted.set(String(event.event_id), event);
    res.writeHead(allowAck ? 200 : 503, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: allowAck, event_id: event.event_id }));
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/events`;
  const notifications: NonNullable<ServeOptions["notifications"]> = { retryMs: 25,
    send: async (event, signal) => {
      const response = await fetch(url, { method: "POST", body: JSON.stringify(event), signal });
      return await response.json() as { ok: boolean; event_id: string };
    },
  };
  const s = await service(undefined, { notifications });
  let current = s.svc;
  const until = async (condition: () => boolean | Promise<boolean>) => {
    const deadline = Date.now() + 6_000;
    while (!(await condition())) {
      assert.ok(Date.now() < deadline, "attention delivery did not reach the expected state");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    await s.agent("ask", { body: { ...body("A quiet update"), kind: "notice", level: 1 } });
    const notice = await s.agent("flush");
    assert.equal(notice.code, 0);
    await s.agent("presented", { review: notice.review_id, channel: "conversation" });
    const ids = [];
    for (const question of ["First sample?", "Another sample?"]) ids.push((await s.agent("ask", { body: body(question) })).id);
    const intent = { task_title: "Import settings", asked: "Prepare the private import.",
      doing: "Choose the internal parser.", scope_delta: "none" };
    const flush = await s.agent("flush", { intent });
    assert.equal((await s.agent("flush")).review_id, null);
    await until(() => attempts >= 2);
    assert.equal(accepted.size, 1);
    const requested = [...accepted.values()][0]!;
    assert.equal(requested.type, "review.ready");
    assert.equal(requested.questions, 2);
    assert.equal(requested.task_title, intent.task_title);
    assert.doesNotMatch(JSON.stringify(requested), /private import|internal parser|First sample/);
    assert.match(String(requested.dedupe_key), new RegExp(String(flush.review_id)));
    await current.close();
    allowAck = true;
    current = await startServer({ dataDir: s.dataDir, port: 0, notifications });
    const options = { config: { ...s.agentCfg, server: current.url }, project: s.project };
    await until(async () => ((await call("show", { id: flush.review_id }, options)).review as { delivery: string }).delivery === "sent");
    assert.equal(accepted.size, 1);
    assert.deepEqual([...accepted.values()][0], requested);
    await call("presented", { review: flush.review_id, channel: "conversation" }, options);
    for (const id of ids) assert.equal((await call("answer", { id, value: "a", channel: "cli" }, options)).code, 0);
    await until(() => [...accepted.values()].some((event) => event.type === "review.resolved"));
    assert.equal(accepted.size, 2);
    assert.ok([...accepted.values()].every((event) => event.dedupe_key === requested.dedupe_key));
    assert.equal([...accepted.values()].find(event => event.type === "review.resolved")?.task_title, undefined);

    await call("ask", { body: body("Private question in an untitled review?") }, options);
    const legacy = await call("flush", {}, options);
    await until(() => [...accepted.values()].some(event => event.review_id === legacy.review_id));
    const untitled = [...accepted.values()].find(event => event.review_id === legacy.review_id)!;
    assert.equal(untitled.task_title, undefined);
    assert.doesNotMatch(JSON.stringify(untitled), /Private question/);
  } finally {
    await current.close();
    receiver.closeAllConnections();
    await new Promise<void>((resolve) => receiver.close(() => resolve()));
  }
});

test("notice-only flush writes a redacted morning report item and records its receipt", async () => {
  const inboxDir = mkdtempSync(path.join(tmpdir(), "utp-report-inbox-"));
  const s = await service(undefined, { inboxDir });
  try {
    const secret = "utp_" + "q".repeat(32);
    const notice = await s.agent("ask", { body: { ...body("A routine import update"), kind: "notice", level: 1,
      why_now: `Keep the checked import. Sample data includes ${secret}.` } });
    const flush = await s.agent("flush");
    assert.equal(flush.digest, true);
    const files = readdirSync(inboxDir).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 1);
    const item = JSON.parse(readFileSync(path.join(inboxDir, files[0]!), "utf8"));
    assert.equal(item.schema, "utp-report-notice/v1");
    assert.equal(item.review_id, flush.review_id);
    assert.match(item.body_md, /Keep the checked import/);
    assert.match(item.body_md, /\[redacted\]/);
    assert.ok(!item.body_md.includes(secret));
    const view = (await s.agent("show", { id: notice.id })).request as { status: string; presented_at: string };
    assert.equal(view.status, "closed");
    assert.ok(Number.isFinite(Date.parse(view.presented_at)));
    await s.agent("flush");
    assert.deepEqual(readdirSync(inboxDir).filter((name) => name.endsWith(".json")), files);
  } finally {
    await s.svc.close();
  }
});

async function presented(s: Awaited<ReturnType<typeof service>>): Promise<string> {
  const asked = await s.agent("ask", { body: body() });
  const flushed = await s.agent("flush");
  await s.agent("presented", { review: flushed.review_id, channel: "conversation" });
  return asked.id as string;
}

test("a request without a valid token is refused", async () => {
  const s = await service();
  try {
    await assert.rejects(call("ping", {}, { config: { server: s.svc.url, token: "utp_wrong" } }),
      (e: unknown) => e instanceof CliError && e.code === 1 && /refused/.test(e.message));
    assert.equal((await s.agent("ping")).machine, "laptop");
  } finally {
    await s.svc.close();
  }
});

test("a service that can't be reached is exit code 32 with the likely causes", async () => {
  const s = await service();
  await s.svc.close();
  await assert.rejects(s.agent("status"),
    (e: unknown) => e instanceof CliError && e.code === 32 && /isn't running/.test(e.message) && /sandbox/.test(e.message));
});

test("a held wait returns as soon as the person answers from another machine", async () => {
  const s = await service();
  try {
    const id = await presented(s);
    const started = Date.now();
    const waiting = s.agent("wait", { id, timeout_s: 8 }, 20_000);
    setTimeout(() => void s.person("answer", { id, value: "b", channel: "conversation" }), 300);
    const r = await waiting;
    assert.equal(r.code, 0, JSON.stringify(r));
    assert.equal((r.answer as { value: string; machine: string }).value, "b");
    assert.equal((r.answer as { machine: string }).machine, "desk");
    assert.ok(Date.now() - started < 5_000, "the wait should end when the answer lands, not at the timeout");
  } finally {
    await s.svc.close();
  }
});

test("a wait with no answer ends at its timeout with exit code 10", async () => {
  const s = await service();
  try {
    const id = await presented(s);
    const started = Date.now();
    const r = await s.agent("wait", { id, timeout_s: 1 }, 10_000);
    assert.equal(r.code, 10);
    assert.ok(Date.now() - started >= 900);
  } finally {
    await s.svc.close();
  }
});

test("concurrent writers from many sessions all commit, and a restart replays every one", async () => {
  const s = await service();
  const asks: Promise<OpResult>[] = [];
  for (let i = 0; i < 25; i++) {
    process.env.UTP_SESSION = `session-${i}`;
    asks.push(s.agent("ask", { body: body(`Question number ${i}?`) }));
  }
  delete process.env.UTP_SESSION;
  const results = await Promise.all(asks);
  assert.ok(results.every((r) => r.code === 0), JSON.stringify(results.find((r) => r.code !== 0)));
  assert.equal(new Set(results.map((r) => r.id)).size, 25);
  await s.svc.close();
  const again = await startServer({ dataDir: s.dataDir, port: 0 });
  try {
    const status = await call("status", {}, { config: { ...s.agentCfg, server: again.url }, project: s.project });
    assert.equal((status.requests as unknown[]).length, 25);
  } finally {
    await again.close();
  }
});

test("a second service on the same data folder can't write to a project the first one holds", async () => {
  const s = await service();
  const second = await startServer({ dataDir: s.dataDir, port: 0 });
  try {
    await s.agent("status");
    const r = await call("status", {}, { config: { ...s.agentCfg, server: second.url }, project: s.project });
    assert.equal(r.code, 30);
  } finally {
    await second.close();
    await s.svc.close();
  }
});

test("projects are found by remote whichever way the remote is spelled", async () => {
  const s = await service();
  try {
    const found = await call("project.find", { remote: "https://github.com/someone/thing" }, { config: s.agentCfg });
    assert.deepEqual((found.projects as { id: string }[]).map((p) => p.id), [s.project]);
    const none = await call("project.find", { remote: "https://github.com/someone/other" }, { config: s.agentCfg });
    assert.equal((none.projects as unknown[]).length, 0);
  } finally {
    await s.svc.close();
  }
});

test("relink refuses queued work or an active grant in either project", async () => {
  const s = await service();
  try {
    const { project } = await s.agent("project.create");
    const to = (project as { id: string }).id;
    const target = (op: string, args: Record<string, unknown> = {}) =>
      call(op, args, { config: s.agentCfg, project: to });
    const relink = () => call("project.relink", { from: s.project, to }, { config: s.agentCfg, opId: "test-relink" });

    const queued = await s.agent("ask", { body: body() });
    const sourceBusy = await relink();
    assert.equal(sourceBusy.code, 19);
    assert.equal(sourceBusy.project, s.project);
    assert.equal((await s.agent("cancel", { id: queued.id })).code, 0);

    const action = body();
    const option = action.options?.[0];
    assert.ok(option);
    option.authorization = { action: "refresh", target: "fixtures", scope: "one fixture" };
    const pending = await target("ask", { body: action });
    const flushed = await target("flush");
    await target("presented", { review: flushed.review_id, channel: "conversation" });
    await target("answer", { id: pending.id, value: "a", channel: "cli" });
    assert.equal((await target("wait", { id: pending.id })).status, "granted");
    const targetBusy = await relink();
    assert.equal(targetBusy.code, 19);
    assert.equal(targetBusy.project, to);
    assert.equal((await target("cancel", { id: pending.id })).code, 0);

    assert.deepEqual(await relink(), { code: 0, project: to });
    await s.agent("ask", { body: body("A later request in the source project") });
    assert.deepEqual(await relink(), { code: 0, project: to });
  } finally {
    await s.svc.close();
  }
});

test("a browser batch presents previews and saves only its displayed revisions", async () => {
  const s = await service();
  try {
    const makeBatch = async () => {
      const cards = [];
      for (const name of ["First", "Second", "Third"]) {
        cards.push(await s.agent("ask", { body: { ...body(name), previews: [{ label: "Text preview", text: "<b>Example output</b>" }] } }));
      }
      const flushed = await s.agent("flush", { intent: { asked: "Compare the <spring> entries.",
        doing: "Select the catalogue order.", scope_delta: "none" } });
      const prep = await s.agent("review-page.prepare", { review: flushed.review_id });
      assert.equal(prep.code, 0, prep.message);
      const url = String(prep.url);
      const before = (await s.agent("show", { id: cards[0]?.id })).request as { status: string };
      assert.equal(before.status, "queued");
      const invalidHost = await new Promise<number | undefined>((resolve, reject) => {
        get(url, { headers: { host: "elsewhere.invalid" } }, (response) => {
          response.resume();
          resolve(response.statusCode);
        }).on("error", reject);
      });
      assert.equal(invalidHost, 403);
      const page = await fetch(url);
      assert.equal(page.status, 200);
      assert.equal(page.headers.get("referrer-policy"), "same-origin");
      const html = await page.text();
      assert.match(html, /Text preview/);
      assert.match(html, /&lt;b&gt;Example output&lt;\/b&gt;/);
      assert.match(html, /First/);
      assert.match(html, /Second/);
      assert.match(html, /Third/);
      assert.match(html, /How sure are you/);
      assert.match(html, /Compare the &lt;spring&gt; entries/);
      assert.match(html, /Wrong options/);
      const cookie = page.headers.get("set-cookie")?.split(";")[0];
      const token = /name="presentation" value="([a-zA-Z0-9_-]+)"/.exec(html)?.[1];
      assert.ok(cookie && token);
      assert.ok(!url.includes(token));
      const origin = new URL(url).origin;
      const form = new URLSearchParams({ presentation: token, "choice-0": "a", "choice-1": "b", "choice-2": "a",
        "sureness-1": "leaning", "feedback-1": "needed_more" });
      const save = (headers: Record<string, string>) => fetch(url, { method: "POST", headers, body: form });
      return { cards, url, save, origin, cookie, form, reviewId: flushed.review_id };
    };

    const current = await makeBatch();
    assert.equal((await current.save({ origin: "https://elsewhere.invalid", cookie: current.cookie })).status, 403);
    assert.equal((await current.save({ origin: current.origin })).status, 403);
    current.form.set("clarify", "1");
    current.form.set("clarify-note-1", "What changes when I choose the second option?");
    const clarification = await current.save({ origin: current.origin, cookie: current.cookie });
    assert.equal(clarification.status, 200);
    assert.match(await clarification.text(), /Clarification requested/);
    const waiting = await s.agent("wait", { id: current.cards[1]?.id });
    assert.equal(waiting.code, 21);
    assert.equal(waiting.answer, null);
    assert.equal((waiting.clarification as { note: string }).note, "What changes when I choose the second option?");
    assert.equal((await s.agent("wait", { id: current.cards[0]?.id })).code, 10);
    current.form.delete("clarify");
    current.form.set("feedback-1", "unknown");
    assert.equal((await current.save({ origin: current.origin, cookie: current.cookie })).status, 400);
    current.form.set("feedback-1", "needed_more");
    const custom = "  Put <maps> first.\nKeep the last two together.  ";
    current.form.set("choice-2", "__custom__");
    current.form.set("custom-2", custom);
    const posted = await current.save({ origin: current.origin, cookie: current.cookie });
    assert.equal(posted.status, 200);
    const receipt = await posted.text();
    assert.match(receipt, /Compare the &lt;spring&gt; entries/);
    assert.ok(receipt.includes(custom.replace("<maps>", "&lt;maps&gt;")));
    assert.ok(receipt.includes(current.cards[2]!.id + "@1"));
    assert.equal((await (await fetch(current.url, { headers: { cookie: current.cookie } })).text()), receipt);
    const customCard = (await s.agent("show", { id: current.cards[2]!.id })).request as { answer: { custom: string } };
    assert.equal(customCard.answer.custom, custom);
    assert.equal((await s.agent("answer", { id: current.cards[2]!.id, channel: "terminal-piped", custom: "A later correction." })).code, 0);
    const originalReceipt = await fetch(current.url, { headers: { cookie: current.cookie } });
    assert.equal(await originalReceipt.text(), receipt);
    const saved = await s.agent("show", { id: current.cards[1]?.id });
    const request = saved.request as { presented_at: string; answer: Record<string, unknown> };
    assert.equal(request.answer.value, "b");
    assert.equal(request.answer.verified, "channel");
    assert.equal(request.answer.sureness, "leaning");
    assert.equal(request.answer.feedback, "needed_more");
    assert.ok(!("active_response_ms" in request.answer));
    assert.ok(Date.parse(request.presented_at) <= Date.parse(String(request.answer.at)));
    const review = (await s.agent("show", { id: current.reviewId })).review as { page_response_ms: number;
      presentations: { id: string; items: string[]; acknowledged_at?: string }[] };
    assert.ok(Number.isSafeInteger(review.page_response_ms) && review.page_response_ms >= 0);
    const presentation = review.presentations.find(p => p.id === request.answer.presentation_id);
    assert.ok(presentation?.acknowledged_at);
    assert.deepEqual(presentation.items, current.cards.map(c => c.id + "@1"));

    const stale = await makeBatch();
    await s.agent("revise", { id: stale.cards[0]?.id, body: body("Changed since presentation") });
    assert.equal((await stale.save({ origin: stale.origin, cookie: stale.cookie })).status, 409);
    const unaffected = await s.agent("show", { id: stale.cards[1]?.id });
    assert.equal((unaffected.request as { answer: unknown }).answer, null);
    const spoofed = await s.agent("answer", { id: stale.cards[1]?.id, value: "a", channel: "review-page" });
    assert.equal((spoofed.answer as { verified: string }).verified, "none");
    await s.svc.close();
    const restarted = await startServer({ dataDir: s.dataDir, port: 0 });
    try {
      const options = { config: { ...s.agentCfg, server: restarted.url }, project: s.project };
      const restored = await call("show", { id: current.reviewId }, options);
      assert.equal((restored.review as { page_response_ms: number }).page_response_ms, review.page_response_ms);
      const restoredCard = await call("show", { id: current.cards[1]?.id }, options);
      assert.deepEqual((restoredCard.request as { answer: unknown }).answer, request.answer);
    } finally {
      await restarted.close();
    }
  } finally {
    await s.svc.close();
  }
});

test("a review link keeps its browser binding after restart and expires at 24 hours", async () => {
  const start = Date.now();
  let time = start;
  const now = () => new Date(time);
  const s = await service(undefined, { now });
  let running = s.svc;
  try {
    await s.agent("ask", { body: body() });
    const review = await s.agent("flush");
    const prepared = await s.agent("review-page.prepare", { review: review.review_id });
    const link = String(prepared.url);
    const visit = (cookie?: string, answers?: URLSearchParams) => new Promise<{ status?: number; setCookie?: string; html: string }>((resolve, reject) => {
      const req = request(link, { agent: false, method: answers ? "POST" : "GET", headers: {
        ...(cookie ? { cookie } : {}), ...(answers ? { origin: new URL(link).origin, "content-type": "application/x-www-form-urlencoded" } : {}) },
      }, (res) => {
        let html = "";
        res.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, setCookie: res.headers["set-cookie"]?.[0], html }));
      });
      req.on("error", reject).end(answers?.toString());
    });
    time = start + 31 * 60_000;
    const opened = await visit();
    assert.equal(opened.status, 200);
    assert.match(opened.setCookie ?? "", /Max-Age=84540;/);
    const cookie = opened.setCookie?.split(";")[0];
    assert.ok(cookie);
    await running.close();
    running = await startServer({ dataDir: s.dataDir, port: Number(new URL(link).port), now });
    assert.equal((await visit()).status, 403);
    time = start + 24 * 60 * 60_000 - 1;
    const returned = await visit(cookie);
    const form = /name="presentation" value="([A-Za-z0-9_-]+)"/.exec(returned.html)?.[1];
    assert.equal(returned.status, 200);
    assert.ok(form);
    const answers = new URLSearchParams({ presentation: form, "choice-0": "a" });
    assert.match((await visit(cookie, answers)).html, /Answers saved/);
    await running.close();
    running = await startServer({ dataDir: s.dataDir, port: Number(new URL(link).port), now });
    assert.match((await visit(cookie, answers)).html, /Answers saved/);
    time++;
    assert.equal((await visit(cookie)).status, 404);
  } finally {
    await running.close();
  }
});

test("the private reviewer socket lists outstanding questions and opens only the selected review",
  { skip: process.platform === "win32" }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "utp-inbox-"));
    const socket = path.join(dir, "review.sock");
    const origin = "https://reviews.example.test";
    const options = { reviewOrigin: origin, reviewInboxSocket: socket };
    const s = await service(undefined, options);
    const browse = (url: string, method = "GET", headers: Record<string, string> = {}, text = "") =>
      new Promise<{ status: number; html: string; headers: import("node:http").IncomingHttpHeaders }>((resolve, reject) => {
        const req = request({ socketPath: socket, path: url, method, headers: { host: "reviews.example.test", ...headers } }, (res) => {
          let html = "";
          res.setEncoding("utf8").on("data", (chunk) => { html += chunk; });
          res.on("end", () => resolve({ status: res.statusCode!, html, headers: res.headers }));
        });
        req.on("error", reject).end(text);
      });
    try {
      assert.equal((await fetch(s.svc.url + "/")).status, 404);
      assert.equal((await fetch(s.svc.url + "/review/invalid")).status, 404);
      assert.equal((await browse("/v1/op", "POST")).status, 404);
      assert.equal((await browse("/", "GET", { host: "different.example.test" })).status, 403);
      assert.match((await browse("/")).html, /No questions are waiting/);
      const card = await s.agent("ask", { body: body("Which <sample> needs review?") });
      assert.doesNotMatch((await browse("/")).html, /Which/);
      const flushed = await s.agent("flush");
      const listed = await browse("/");
      assert.equal(listed.status, 200);
      assert.equal(listed.headers["cache-control"], "no-store");
      assert.match(listed.html, /Which &lt;sample&gt; needs review/);
      const path = `/open/${s.project}/${flushed.review_id}`;
      assert(listed.html.includes(path));
      assert.equal((await browse(path, "POST", { origin: "https://other.example.test" })).status, 403);
      const open = await browse(path, "POST", { origin });
      assert.equal(open.status, 303);
      const target = open.headers.location!;
      assert.match(target, /^\/review\/[A-Za-z0-9_-]+$/);
      const current = await browse(target);
      assert.match(current.html, /Which &lt;sample&gt; needs review/);
      const cookie = current.headers["set-cookie"]?.[0]?.split(";")[0];
      const form = /name="presentation" value="([A-Za-z0-9_-]+)"/.exec(current.html)?.[1];
      assert.ok(cookie && form);
      assert.equal((await browse(target, "POST", { origin, cookie, "content-type": "application/x-www-form-urlencoded" },
        new URLSearchParams({ presentation: form, "choice-0": "a" }).toString())).status, 200);
      assert.equal(((await s.agent("show", { id: card.id })).request as { status: string }).status, "answered");
      assert.match((await browse("/")).html, /No questions are waiting/);
    } finally {
      await s.svc.close();
    }
  });
