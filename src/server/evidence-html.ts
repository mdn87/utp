import type { EvidenceItem } from "../core/types.js";
import { parseAttachmentSource } from "../core/attachment.js";
import { escapeText } from "./html-text.js";

/** Only full-revision GitHub file permalinks can become external navigation. */
function pinnedFile(source: string): { href: string; label: string } | undefined {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9_.-]+)\/blob\/([a-f0-9]{40}|[a-f0-9]{64})\/([^?#\\\s]+)(?:#L[1-9]\d*(?:-L[1-9]\d*)?)?$/i.exec(source);
  if (!match || [".", ".."].includes(match[2]!)) return undefined;
  try {
    const parts = match[4]!.split("/").map(decodeURIComponent);
    if (parts.some(part => !part || part === "." || part === ".." || /[\\/\x00-\x1f\x7f]/.test(part))) return undefined;
    return { href: new URL(source).href, label: `${parts.at(-1)} on GitHub (${match[1]}/${match[2]} at ${match[3]!.slice(0, 8)})` };
  } catch {
    return undefined;
  }
}

export function goalEvidenceHtml(items: readonly EvidenceItem[], attachmentUrl?: (index: number) => string | undefined): string {
  if (!items.length) return "";
  const rows = items.map((item, index) => {
    const link = pinnedFile(item.source);
    const attachment = parseAttachmentSource(item.source);
    const fileUrl = attachment && attachmentUrl?.(index);
    const source = fileUrl && attachment
      ? `<a href="${escapeText(fileUrl)}" target="_blank" rel="noopener noreferrer">Open ${escapeText(attachment.name)} (protected file, new tab)</a>`
      : link
      ? `<a href="${escapeText(link.href)}" target="_blank" rel="noopener noreferrer">${escapeText(link.label)} (opens in a new tab)</a>`
      : escapeText(item.source);
    return `<li>${escapeText(item.claim)} (${escapeText(item.kind)}, ${source}, ${escapeText(item.date)})</li>`;
  });
  const extra = rows.length - 1;
  return `<ul class="item-evidence">${rows[0]}</ul>` + (extra
    ? `<details class="more-evidence"><summary>${extra} more ${extra === 1 ? "source" : "sources"}</summary><ul class="item-evidence">${rows.slice(1).join("")}</ul></details>` : "");
}

function visualEvidence(items: readonly EvidenceItem[]) {
  return items.flatMap((item, index) => {
    const type = parseAttachmentSource(item.source)?.mediaType;
    return type && (type.startsWith("image/") || type === "video/mp4") ? [{ item, index, type }] : [];
  }).slice(0, 2);
}

export function hasPairedVideos(items: readonly EvidenceItem[]): boolean {
  const media = visualEvidence(items);
  return media.length === 2 && media.every(entry => entry.type === "video/mp4");
}

/** Comparison filenames can be private. Describe each proof using the supplied claim. */
export function comparisonEvidenceHtml(items: readonly EvidenceItem[], attachmentUrl: (index: number) => string, interactive = false): string {
  const display = visualEvidence(items);
  const shown = new Set(display.map(({ index }) => index));
  const figures = display.map(({ item, index, type }) => {
    const url = escapeText(attachmentUrl(index));
    const label = escapeText(item.claim);
    const media = type === "video/mp4"
      ? `<video controls playsinline preload="metadata" src="${url}" aria-label="${label}"></video>`
      : `<img src="${url}" alt="${label}">`;
    return `<figure><figcaption>${label} <small>(${escapeText(item.kind)}, ${escapeText(item.date)})</small></figcaption>${media}<a href="${url}" target="_blank" rel="noopener noreferrer">Open full-size evidence</a></figure>`;
  });
  const other = items.flatMap((item, index) => {
    if (shown.has(index)) return [];
    const source = parseAttachmentSource(item.source)
      ? `<a href="${escapeText(attachmentUrl(index))}" target="_blank" rel="noopener noreferrer">Open protected evidence</a>`
      : escapeText(item.source);
    return [`<li>${escapeText(item.claim)} (${escapeText(item.kind)}, ${source}, ${escapeText(item.date)})</li>`];
  });
  return (figures.length ? `<section class="attachment-comparison compare" aria-label="Comparison evidence">${figures.join("")}</section>` : "")
    + (interactive && hasPairedVideos(items) ? '<button type="button" class="button-secondary" data-play-comparison>Play both from the start</button>' : "")
    + (other.length ? `<ul class="item-evidence">${other.join("")}</ul>` : "");
}
