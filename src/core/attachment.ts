import { existsSync } from "node:fs";
import path from "node:path";
import type { RequestBody } from "./types.js";

/** References travel with the review. File bytes stay in the producing project's store. */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const mediaTypes = new Map(Object.entries({
  txt: "text/plain", html: "text/html", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp",
  pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", zip: "application/zip",
}));

export function attachmentMediaType(name: unknown): string | undefined {
  if (typeof name !== "string" || !name || name.length > 150 || name.trim() !== name
    || /[\\/:\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name)) return undefined;
  return mediaTypes.get(/\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "");
}

export function parseAttachmentSource(source: string): { digest: string; name: string; mediaType: string } | undefined {
  const match = /^utp-attachment:([0-9a-f]{64})\/([^/?#]{1,1800})$/.exec(source);
  if (!match) return undefined;
  try {
    const name = decodeURIComponent(match[2]!);
    const mediaType = attachmentMediaType(name);
    if (mediaType && encodeURIComponent(name) === match[2]) return { digest: match[1]!, name, mediaType };
  } catch { /* An old or malformed reference stays plain text. */ }
  return undefined;
}

/** Check the producing project's immutable file without loading its bytes. */
export function hasAttachment(projectDir: string, source: string): boolean {
  const ref = parseAttachmentSource(source);
  return !!ref && existsSync(path.join(projectDir, "attachments", ref.digest));
}

/** Both the stored judge and its anonymous reviewer view can contain media. */
export function needsEvidencePage(body: RequestBody): boolean {
  const attached = (item: { source: string }) => Boolean(parseAttachmentSource(item.source));
  return Boolean(body.previews?.some(p => "data" in p)
    || body.blind?.candidates.some(c => "data" in c.artifact)
    || body.evidence?.some(attached)
    || body.goals?.some(g => g.evidence.some(attached)));
}
