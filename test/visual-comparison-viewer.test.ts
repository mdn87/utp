import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { mkdtempSync } from "./support/tmp.js";
import { startServer } from "../src/server/http.js";
import { createToken } from "../src/server/tokens.js";
import { imageInspectorHash, imageInspectorTag } from "../src/server/review-html.js";

// Valid 2x2 PNG fixtures (different pixels so blind normalization accepts them as distinct).
const PNG_A = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP8zwACTGCSAQANHQEDgslx/wAAAABJRU5ErkJggg==";
const PNG_B = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4nGNkYPjPwMDAxAAGAAsfAQMU4wsAAAAAAElFTkSuQmCC";

async function startFixture() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "utp-visual-compare-"));
  const token = createToken(dataDir, "test-host");
  const live = await startServer({ dataDir, port: 0 });
  const op = async (opName: string, args: Record<string, unknown> = {}, project?: string) => {
    const endpoint = opName === "attachment.put" ? "/v1/attachment" : "/v1/op";
    const res = await fetch(`${live.url}${endpoint}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ op: opName, ...(project ? { project } : {}), args }),
    });
    return (await res.json()) as Record<string, unknown>;
  };
  try {
    const init = await op("project.create", { name: "Visual Test", remote: "git@github.com:someone/visual-test.git" });
    assert.equal(init.code, 0, String(init.message));
    const project = (init.project as { id: string }).id;
    return { svc: live, op: (name: string, args?: Record<string, unknown>) => op(name, args, project) };
  } catch (err) {
    await live.close();
    throw err;
  }
}

test("image blind judge defaults to large stacked view, renders fullscreen A/B lightbox, and hashes CSP script", async () => {
  const fx = await startFixture();
  try {
    const asked = await fx.op("ask", {
      body: {
        kind: "judge",
        question: "Which visual layout is easier to scan?",
        summary: "Compare desktop and mobile craft across both anonymous candidates.",
        why_now: "Pick one direction before implementation.",
        level: 3,
        level_reason: "Visual taste requires human judgment.",
        stakes: { reversibility: "easy" },
        blind: {
          candidates: [
            { identity: "Secret Museum Direction", artifact: { media_type: "image/png", data: PNG_A } },
            { identity: "Secret Editorial Direction", artifact: { media_type: "image/png", data: PNG_B } },
          ],
        },
      },
    });
    assert.equal(asked.code, 0, String(asked.message));
    const flushed = await fx.op("flush");
    assert.equal(flushed.code, 0);
    const prep = await fx.op("review-page.prepare", { review: flushed.review_id });
    assert.equal(prep.code, 0);
    const res = await fetch(String(prep.url));
    assert.equal(res.status, 200);
    const html = await res.text();
    const csp = res.headers.get("content-security-policy") ?? "";

    // Blind identities stay hidden.
    assert.doesNotMatch(html, /Secret Museum Direction|Secret Editorial Direction/);

    // Large stacked view + view-mode toolbar + fullscreen lightbox triggers + modal present.
    assert.match(html, /class="compare-stage compare-visual"/);
    assert.match(html, /class="compare" data-compare-layout="stack"/);
    assert.match(html, /data-compare-mode="stack" aria-pressed="true"/);
    assert.match(html, /data-compare-mode="side-by-side" aria-pressed="false"/);
    assert.match(html, /class="compare-media-trigger" data-lightbox-open="0"/);
    assert.match(html, /class="compare-media-trigger" data-lightbox-open="1"/);
    assert.match(html, /<dialog class="image-lightbox" id="utp-lightbox"/);
    assert.ok(html.includes(imageInspectorTag));

    // CSP includes the exact SHA-256 hash of the image inspector script.
    assert.ok(csp.includes(`'sha256-${imageInspectorHash}'`), `CSP missing image inspector hash: ${csp}`);
    assert.match(csp, /img-src data:/);
  } finally {
    await fx.svc.close();
  }
});

test("text-only blind judge omits image lightbox markup and emits no script-src in CSP", async () => {
  const fx = await startFixture();
  try {
    const asked = await fx.op("ask", {
      body: {
        kind: "judge",
        question: "Which text draft is clearer?",
        summary: "Compare opening sentences.",
        why_now: "Choose wording before publishing.",
        level: 3,
        level_reason: "Tone judgment belongs to the person.",
        stakes: { reversibility: "easy" },
        blind: {
          candidates: [
            { identity: "Draft Alpha", artifact: { text: "First candidate sentence." } },
            { identity: "Draft Beta", artifact: { text: "Second candidate sentence." } },
          ],
        },
      },
    });
    assert.equal(asked.code, 0, String(asked.message));
    const flushed = await fx.op("flush");
    const prep = await fx.op("review-page.prepare", { review: flushed.review_id });
    const res = await fetch(String(prep.url));
    const html = await res.text();
    const csp = res.headers.get("content-security-policy") ?? "";

    assert.match(html, /class="compare"/);
    assert.doesNotMatch(html, /class="compare-stage compare-visual"/);
    assert.doesNotMatch(html, /id="utp-lightbox"/);
    assert.doesNotMatch(csp, /script-src/);
  } finally {
    await fx.svc.close();
  }
});

test("protected image comparison evidence gets large stacked toolbar, lightbox, and strict CSP hash", async () => {
  const fx = await startFixture();
  try {
    const upA = await fx.op("attachment.put", { name: "before.png", data: PNG_A });
    const upB = await fx.op("attachment.put", { name: "after.png", data: PNG_B });
    assert.equal(upA.code, 0);
    assert.equal(upB.code, 0);
    const asked = await fx.op("ask", {
      body: {
        kind: "choose",
        category: "approach",
        question: "Does the updated layout improve scannability?",
        summary: "Compare before and after captures at desktop width.",
        why_now: "Decide before merging the layout patch.",
        level: 2,
        level_reason: "Visual confirmation before merge.",
        stakes: { reversibility: "easy" },
        options: [
          { id: "keep", label: "Keep updated layout", consequence: "Merge the change." },
          { id: "revert", label: "Revert", consequence: "Keep the previous layout." },
        ],
        evidence: [
          { claim: "Before capture", kind: "observed", source: String(upA.source), date: "2026-12-18" },
          { claim: "After capture", kind: "observed", source: String(upB.source), date: "2026-12-18" },
        ],
      },
    });
    assert.equal(asked.code, 0, String(asked.message));
    const flushed = await fx.op("flush");
    const prep = await fx.op("review-page.prepare", { review: flushed.review_id });
    const res = await fetch(String(prep.url));
    const html = await res.text();
    const csp = res.headers.get("content-security-policy") ?? "";

    assert.match(html, /class="attachment-comparison compare" data-compare-layout="stack"/);
    assert.match(html, /class="compare-stage compare-visual"/);
    assert.match(html, /Open full-size evidence/);
    assert.match(html, /<dialog class="image-lightbox" id="utp-lightbox"/);
    assert.ok(csp.includes(`'sha256-${imageInspectorHash}'`));
    assert.match(csp, /img-src data: 'self'/);
  } finally {
    await fx.svc.close();
  }
});
