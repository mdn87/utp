import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import type { RequestView } from "../cli/render.js";
import { attachmentMediaType, MAX_ATTACHMENT_BYTES, parseAttachmentSource } from "../core/attachment.js";
import { EXIT, type OpResult } from "../core/types.js";
import { isolatedArtifact, sendIsolatedHtml } from "./artifact-html.js";

const MAX_PROJECT_BYTES = 128 * 1024 * 1024;
const MAX_PROJECT_FILES = 256;
const digestName = /^[a-f0-9]{64}$/;

/** Called after the service opens the project's engine and acquires its single-writer lock. */
export function putAttachment(storesDir: string, project: string, args: Record<string, unknown>): OpResult {
  const { name, data } = args;
  if (typeof name !== "string" || !attachmentMediaType(name)) return { code: EXIT.CHECK_FAILED, message: "Use a named text, HTML, image, PDF, audio, MP4 or ZIP file." };
  if (typeof data !== "string" || !data.length || data.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) {
    return { code: EXIT.CHECK_FAILED, message: "An evidence file must contain 1 byte to 8 MiB." };
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.length > MAX_ATTACHMENT_BYTES || bytes.toString("base64") !== data) return { code: EXIT.CHECK_FAILED, message: "Invalid evidence file encoding or size." };
  const digest = createHash("sha256").update(bytes).digest("hex");
  const dir = path.join(storesDir, project, "attachments");
  const file = path.join(dir, digest);
  // Encode before writing: an invalid Unicode name cannot leave an unreferenced blob.
  let source: string;
  try { source = `utp-attachment:${digest}/${encodeURIComponent(name)}`; }
  catch { return { code: EXIT.CHECK_FAILED, message: "The evidence filename must be valid Unicode." }; }
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stored = readdirSync(dir).filter(entry => digestName.test(entry));
    if (stored.length >= MAX_PROJECT_FILES || stored.reduce((n, entry) => n + statSync(path.join(dir, entry)).size, bytes.length) > MAX_PROJECT_BYTES) {
      return { code: EXIT.NOT_ALLOWED, message: "The project's evidence storage is full. Keep the file at its source and attach a smaller excerpt." };
    }
    const temp = path.join(dir, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, bytes, { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    } finally { rmSync(temp, { force: true }); }
  }
  return { code: EXIT.OK, source, bytes: bytes.length };
}

export function readAttachment(storesDir: string, project: string, source: string) {
  const ref = parseAttachmentSource(source);
  if (!ref) return undefined;
  try { return { ...ref, bytes: readFileSync(path.join(storesDir, project, "attachments", ref.digest)) }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Only a source named by a pinned goal is eligible. Callers establish reviewer access first. */
export function sendGoalAttachment(res: ServerResponse, storesDir: string, project: string, card: RequestView | undefined, goal: number, evidence: number): void {
  const source = card?.body.kind === "accept" ? card.body.goals?.[goal]?.evidence[evidence]?.source : undefined;
  sendEvidenceFile(res, storesDir, project, source);
}

/** Read only a top-level source in the pinned, reviewer-visible card. */
export function sendCardAttachment(res: ServerResponse, storesDir: string, project: string,
  card: RequestView | undefined, evidence: number): void {
  const source = card?.body.evidence?.[evidence]?.source;
  sendEvidenceFile(res, storesDir, project, source);
}

function sendEvidenceFile(res: ServerResponse, storesDir: string, project: string, source?: string): void {
  const file = source && readAttachment(storesDir, project, source);
  const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'; base-uri 'none'" };
  if (!file) {
    res.writeHead(404, { ...headers, "content-type": "text/plain; charset=utf-8" });
    res.end("This evidence file is unavailable. Return to the review to request an excerpt.");
    return;
  }
  const disposition = ["text/html", "application/pdf", "application/zip"].includes(file.mediaType) ? "attachment" : "inline";
  const name = encodeURIComponent(file.name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
  res.writeHead(200, { ...headers, "content-type": file.mediaType, "content-length": file.bytes.length,
    "content-disposition": `${disposition}; filename*=UTF-8''${name}` });
  res.end(file.bytes);
}

/** Navigation or download never serves executable HTML at the review origin. */
export function sendArtifact(res: ServerResponse, storesDir: string, project: string, card: RequestView | undefined, framed: boolean): void {
  const source = card?.body.artifact?.source;
  if (framed && source) {
    const file = readAttachment(storesDir, project, source);
    if (file?.mediaType === "text/html") return sendIsolatedHtml(res, isolatedArtifact(file.bytes));
  }
  sendEvidenceFile(res, storesDir, project, source);
}
