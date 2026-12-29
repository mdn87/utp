// Optional local Windows poll integration. This channel is for scheduling,
// never a source of authority for a review, grant or answer.
import { appendFileSync, fstatSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

let consumed = false;
let connected = false;

function reply(): string {
  const buf = Buffer.alloc(160);
  for (let i = 0; i < buf.length; i++) {
    if (readSync(0, buf, i, 1, null) !== 1) break;
    if (buf[i] === 10) return buf.toString("ascii", 0, i);
  }
  throw new Error("Invalid poll reply");
}

function record(root: string, event: "shadow" | "refused"): void {
  // Diagnostic only. Bound repeated direct launches to a small local file.
  const file = path.join(root, "nectan-refusals.log");
  const line = new Date().toISOString() + " " + event + "\n";
  try {
    let full = false;
    try { full = statSync(file).size >= 65536; } catch { /* first event */ }
    if (full) writeFileSync(file, line);
    else appendFileSync(file, line);
  } catch { /* A logging failure must never admit an unproved poll. */ }
}

export function admitPoll(root: string): "granted" | "refused" | "shadow" | undefined {
  const managed = process.env.UTP_NECTAN_PIPE === "1";
  let mode: string;
  try { mode = readFileSync(path.join(root, "nectan-mode"), "utf8").trim(); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !managed) return undefined;
    mode = "invalid";
  }
  if (managed && !consumed && (mode === "shadow" || mode === "enforce")) {
    consumed = true;
    delete process.env.UTP_NECTAN_PIPE;
    try {
      // The pinned broker consumes the native proof first. Its new anonymous
      // pipe is private to this one child. An environment flag alone cannot run it.
      // Node on Windows reports S_IFIFO in mode but isFIFO() returns false.
      const pipe = process.platform === "win32" && (fstatSync(0).mode & 0xf000) === 0x1000;
      if (pipe && reply() === `utp-pickup ${process.ppid} ${process.pid}`) {
        connected = true;
        return "granted";
      }
    } catch { /* lost parent, closed pipe or malformed input */ }
  }
  const event = mode === "shadow" && !managed ? "shadow" : "refused";
  record(root, event);
  return event;
}

// The verified parent owns the inheritable run lock. Ask it to launch the
// fixed Codex operation as a sibling, never a shell or a detached grandchild.
export function queueThroughParent(session: string, message: string): string {
  if (!connected) return "not-started";
  const line = Buffer.from("queue " + JSON.stringify([session, message]) + "\n");
  if (line.length > 32768) return "not-started";
  try {
    // A partial line cannot cause delivery. The parent parses only complete frames.
    writeFileSync(1, line);
  } catch {
    connected = false;
    return "not-started";
  }
  try {
    const outcome = reply();
    if (["queued", "queued-with-warning", "not-started"].includes(outcome)) return outcome;
  } catch { /* Never retry after a possibly successful send. */ }
  connected = false;
  return "uncertain";
}
