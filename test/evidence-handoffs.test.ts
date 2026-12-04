import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReviewView } from "../src/cli/render.js";
import { reviewHtml } from "../src/server/review-html.js";

const rev = "1234567890abcdef1234567890abcdef12345678";
const pinned = `https://github.com/example/widget/blob/${rev}/docs/phone%20review.md#L2-L5`;

function render(sources: string[]): string {
  const review: ReviewView = { id: "V-sample", items: [{
    id: "R-sample", revision: 2, current: true, status: "presented", answer: null, flags: [],
    body: {
      kind: "accept", question: "Does the receipt explain what happens next?",
      why_now: "A partial answer calls for a clearer receipt.", level: 2,
      level_reason: "The reader judges the message.", stakes: { reversibility: "easy" },
      goals: [{ id: "receipt", goal: "I can leave after sending.", coverage: "partly_covered",
        evidence: sources.map(source => ({ claim: "The receipt appeared once.", kind: "observed", source, date: "2026-10-12" })) }],
    },
  }] };
  return reviewHtml(review, "fixture-form");
}

test("acceptance evidence links a pinned file above the answers and keeps other source records readable", () => {
  const html = render([pinned, "local/report <draft>.txt"]);
  const anchor = html.match(/<a\b[^>]*href="https:\/\/github\.com[^>]*>[\s\S]*?<\/a>/)?.[0];
  assert.ok(anchor);
  assert.ok(anchor.includes(`href="${pinned}"`));
  assert.match(anchor, /target="_blank"/);
  assert.match(anchor, /rel="noopener noreferrer"/);
  for (const label of ["phone review.md", "GitHub", "12345678", "new tab"]) assert.ok(anchor.includes(label));
  assert.ok(html.indexOf(anchor) < html.indexOf('name="item-0-0"'));
  assert.match(html, /The receipt appeared once/);
  assert.match(html, /2026-10-12/);
  assert.match(html, /local\/report &lt;draft&gt;\.txt/);
  assert.ok(html.includes('value="partly"'));
});

test("legacy references and unrecognized destinations remain plain text", () => {
  for (const source of [
    "evidence/file.md", "https://github.com/example/widget/blob/main/file.md",
    pinned.replace("github.com", "example.org"), pinned.replace("github.com", "reader@github.com"),
    pinned.replace("/docs/", "/%2e%2e/"), pinned.replace("phone%20review.md", "one%2ftwo"),
    pinned.replace("https:", "http:"), pinned.replace("#L2-L5", "?raw=true"),
  ]) {
    assert.doesNotMatch(render([source]), /<a\b[^>]*target="_blank"/, source);
  }
});
