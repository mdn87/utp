import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import type { ReviewArtifact } from "../core/review-artifact.js";
import { escapeText } from "./html-text.js";

/** The build copies the bundled example next to this module, independently of the calling project. */
export function formatGallery(): string {
  return readFileSync(new URL("./review-formats.html", import.meta.url), "utf8");
}

const isolatedPolicy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'";

export function sendIsolatedHtml(res: ServerResponse, html: string, gallery = false): void {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store",
    "content-security-policy": isolatedPolicy + (gallery ? "; sandbox allow-scripts allow-downloads; frame-ancestors 'none'" : "; sandbox allow-scripts; frame-src data:; frame-ancestors 'self'"),
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), display-capture=()",
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff",
  });
  res.end(html);
}

/** Only this fixed shell sees the protected URL. Its inner document can load data URLs only. */
export function isolatedArtifact(bytes: Buffer): string {
  const binding = randomBytes(24).toString("base64url");
  const original = bytes.toString("utf8");
  const doctype = original.match(/^\uFEFF?\s*<!doctype\s+html\s*>/i)?.[0] ?? "";
  const ready = `<script>window.utpExport=text=>parent.postMessage({type:'utp.export/v1',binding:'${binding}',text},'*');</script>`;
  const document = (doctype || "<!doctype html>") + ready + original.slice(doctype.length);
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Review artifact</title><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}p{font:1rem system-ui;padding:1rem}</style>
<div id="content"></div>
<p hidden>This artifact changed pages. Reopen the review to inspect the original.</p>
<script>
const frame=document.createElement('iframe');
frame.title='Artifact content';
frame.setAttribute('sandbox','allow-scripts');
frame.referrerPolicy='no-referrer';
let loaded=false;
frame.addEventListener('load',()=>{
  if(loaded) {
    frame.remove();
    document.querySelector('p').hidden=false;
    parent.postMessage({type:'utp.artifact-closed/v1'},'*');
  }
  loaded=true;
});
window.addEventListener('message',event=>{
  if(!loaded || !frame.isConnected || event.origin!=='null' || event.source!==frame.contentWindow) return;
  const data=event.data;
  if(data?.type==='utp.export/v1' && data.binding==='${binding}' && typeof data.text==='string' && data.text.length<=4000)
    parent.postMessage({type:'utp.export/v1',text:data.text},'*');
});
frame.src='data:text/html;charset=utf-8;base64,${Buffer.from(document).toString("base64")}';
document.querySelector('#content').replaceWith(frame);
</script></html>`;
}

/** The isolated document can propose text. Only the reviewer can copy it into a note or save an answer. */
const controls = `for (const panel of document.querySelectorAll('details.review-artifact')) {
  const frame = panel.querySelector('iframe');
  panel.addEventListener('toggle', () => {
    if (panel.open && !frame.hasAttribute('src')) frame.src = frame.dataset.artifactUrl;
  });
  const proposed = panel.querySelector('[data-export-preview]');
  const add = panel.querySelector('[data-add-export]');
  const note = panel.closest('article')?.querySelector('textarea[name^="reply-"]');
  if (!proposed || !add || !note) continue;
  const clear = () => { proposed.textContent = ''; proposed.parentElement.hidden = true; };
  panel.querySelector('[data-discard-export]').addEventListener('click', clear);
  panel.addEventListener('toggle', () => { if (!panel.open) clear(); });
  window.addEventListener('message', event => {
    const data = event.data;
    if (event.origin !== 'null' || event.source !== frame.contentWindow) return;
    if (data?.type === 'utp.artifact-closed/v1') { clear(); return; }
    if (!panel.open || !proposed.parentElement.hidden || data?.type !== 'utp.export/v1'
        || typeof data.text !== 'string' || !data.text.trim() || data.text.length > 4000
        || /[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u202a-\\u202e\\u2066-\\u2069]/.test(data.text)) return;
    proposed.textContent = data.text;
    proposed.parentElement.hidden = false;
  });
  add.addEventListener('click', () => {
    const text = proposed.textContent;
    if (!text) return;
    note.value += (note.value ? '\\n' : '') + text;
    note.dispatchEvent(new Event('input', {bubbles:true}));
    clear();
    note.focus();
  });
}`;
export const artifactScript = `<script>${controls}</script>`;
export const artifactHash = createHash("sha256").update(controls).digest("base64");

export function artifactHtml(a: ReviewArtifact, url: string, open: boolean, exportNote: boolean): string {
  const source = escapeText(url);
  return `<details class="review-artifact"${open ? " open" : ""}><summary>${escapeText(a.title)}</summary>
    <p class="muted">${escapeText(a.format)} · Source revision <code>${escapeText(a.revision)}</code> · Generated <time>${escapeText(a.generated_at)}</time></p>
    <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" title="${escapeText(a.title)}" data-artifact-url="${source}"${open ? ` src="${source}"` : ""}></iframe>
    <a href="${source}" download>Download original HTML</a>
    ${exportNote ? '<section hidden aria-live="polite"><h3>Export from this artifact</h3><pre data-export-preview></pre><button type="button" class="button-secondary" data-add-export>Add to my note</button> <button type="button" class="button-secondary" data-discard-export>Discard export</button></section>' : ""}
    </details>`;
}
