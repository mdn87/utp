// Append-only, crash-consistent event store for one project
// (docs/concept/lifecycle.md, "Crash-consistent writes").
//
// Write order for each operation:
//   1. each payload goes to a temporary file, is flushed, and is renamed into
//      place under its content hash;
//   2. one newline-terminated event line, carrying the operation id and its
//      result, is appended and flushed. That line is the commit point.
// On open, a last line without a final newline, or one that doesn't parse, is
// a torn write: it moves to quarantine.jsonl and its operation counts as not
// done, so a retry with the same operation id performs it exactly once.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, ftruncateSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export interface StoredEvent {
  seq: number;
  type: string;
  at: string;
  op_id?: string;
  actor?: { machine?: string; session?: string };
  payloads?: Record<string, string>;
  data: Record<string, unknown>;
  result?: unknown;
}

export type NewEvent = Omit<StoredEvent, "seq" | "payloads">;

export type CrashPoint = "after-payload" | "mid-event" | "after-event";

export class StoreBusyError extends Error {
  constructor(lockPath: string, holder: string) {
    super(`store is in use by another process (${holder}); lock: ${lockPath}`);
  }
}

export class CorruptStoreError extends Error {}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function fsyncDir(dir: string): void {
  // Makes a rename durable on POSIX. Windows can't open a directory for
  // fsync; NTFS journals the rename itself, so this is skipped there.
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* best effort */ }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What a lock file records about its holder. The last two are written on Linux only. */
export interface LockInfo {
  pid?: number;
  host?: string;
  started_at?: string;
  /** The id of the boot the lock was taken in. */
  boot_id?: string;
  /** When the holder started, in clock ticks since that boot. */
  start_ticks?: number;
}

/** What can be learned about whatever has a lock's process id now. null: not known here. */
export interface HolderProbe {
  alive(pid: number): boolean;
  isThread(pid: number): boolean | null;
  bootId(): string | null;
  startTicks(pid: number): number | null;
}

const LOCK_HOLDER_ENDED = "its process has ended";

/**
 * Why a lock file no longer has a holder, or null while it may still have one.
 *
 * "Something is running with this id" is not enough. After a restart the id
 * can belong to another process, or on Linux to a thread of one, and the lock
 * would then be honoured for as long as that runs. The checks that go further
 * use the boot's id and the holder's start counted from boot. They never use
 * the wall clock: a machine whose clock was wrong when the lock was written
 * would have a live holder's lock taken from it.
 */
export function staleLockReason(info: LockInfo, host: string, probe: HolderProbe): string | null {
  if (info.host !== host || typeof info.pid !== "number") return null;
  if (!probe.alive(info.pid)) return LOCK_HOLDER_ENDED;
  // A holder records its process id, so an id that names a thread is not the holder.
  if (probe.isThread(info.pid) === true) return "its id now belongs to a thread of another process";
  const boot = probe.bootId();
  if (typeof info.boot_id === "string" && boot !== null && info.boot_id !== boot) {
    return "it was taken before this machine last started";
  }
  const ticks = probe.startTicks(info.pid);
  if (typeof info.start_ticks === "number" && ticks !== null && info.start_ticks !== ticks) {
    return "its id now belongs to a process that started later";
  }
  return null;
}

function readProc(file: string): string | null {
  if (process.platform !== "linux") return null;
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const systemProbe: HolderProbe = {
  alive: isAlive,
  isThread(pid) {
    const group = /^Tgid:\s*(\d+)$/m.exec(readProc(`/proc/${pid}/status`) ?? "");
    return group ? Number(group[1]) !== pid : null;
  },
  bootId() {
    return readProc("/proc/sys/kernel/random/boot_id")?.trim() || null;
  },
  startTicks(pid) {
    const stat = readProc(`/proc/${pid}/stat`);
    if (stat === null) return null;
    // The name in parentheses can hold spaces and parentheses. The fields after
    // the last ")" are fixed, and the start time is the 20th of them.
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isSafeInteger(ticks) ? ticks : null;
  },
};

export class EventStore {
  private events: StoredEvent[] = [];
  private byOp = new Map<string, StoredEvent>();
  private lockFd: number | undefined;
  private readonly logPath: string;
  private readonly lockPath: string;
  private readonly payloadDir: string;

  constructor(
    readonly dir: string,
    private readonly opts: { crashAt?: CrashPoint } = {},
  ) {
    this.logPath = path.join(dir, "events.jsonl");
    this.lockPath = path.join(dir, "store.lock");
    this.payloadDir = path.join(dir, "payloads");
  }

  open(): void {
    mkdirSync(this.payloadDir, { recursive: true });
    this.acquireLock();
    try {
      this.repairTail();
      this.load();
    } catch (e) {
      this.close();
      throw e;
    }
  }

  close(): void {
    if (this.lockFd === undefined) return;
    closeSync(this.lockFd);
    this.lockFd = undefined;
    try { unlinkSync(this.lockPath); } catch { /* already gone */ }
  }

  all(): readonly StoredEvent[] {
    return this.events;
  }

  findOp(opId: string): StoredEvent | undefined {
    return this.byOp.get(opId);
  }

  putPayload(value: unknown): string {
    const text = JSON.stringify(value);
    const sha = sha256(text);
    const final = path.join(this.payloadDir, `${sha}.json`);
    if (existsSync(final)) return sha;
    const tmp = path.join(this.payloadDir, `.tmp-${randomBytes(6).toString("hex")}`);
    const fd = openSync(tmp, "w");
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, final);
    fsyncDir(this.payloadDir);
    return sha;
  }

  getPayload<T = unknown>(sha: string): T {
    const text = readFileSync(path.join(this.payloadDir, `${sha}.json`), "utf8");
    if (sha256(text) !== sha) throw new CorruptStoreError(`payload ${sha} doesn't match its hash`);
    return JSON.parse(text) as T;
  }

  /**
   * Commits one event. If an event with the same operation id is already
   * committed, returns that event unchanged instead (retries are exact).
   */
  append(e: NewEvent, payloads: Record<string, unknown> = {}): StoredEvent {
    if (this.lockFd === undefined) throw new Error("store is not open");
    if (e.op_id) {
      const existing = this.byOp.get(e.op_id);
      if (existing) return existing;
    }
    const shas: Record<string, string> = {};
    for (const [name, value] of Object.entries(payloads)) shas[name] = this.putPayload(value);
    this.crash("after-payload");
    const stored: StoredEvent = {
      seq: this.events.length + 1,
      ...e,
      ...(Object.keys(shas).length ? { payloads: shas } : {}),
    };
    const line = Buffer.from(JSON.stringify(stored) + "\n", "utf8");
    const fd = openSync(this.logPath, "a");
    try {
      if (this.opts.crashAt === "mid-event") {
        writeSync(fd, line.subarray(0, Math.floor(line.length / 2)));
        fsyncSync(fd);
        this.die();
      }
      writeSync(fd, line);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.crash("after-event");
    this.events.push(stored);
    if (stored.op_id) this.byOp.set(stored.op_id, stored);
    return stored;
  }

  private crash(point: CrashPoint): void {
    if (this.opts.crashAt === point) this.die();
  }

  private die(): never {
    // A real crash: no exit handlers, no lock release.
    process.kill(process.pid, "SIGKILL");
    throw new Error("unreachable");
  }

  private acquireLock(): void {
    const holder = JSON.stringify({
      pid: process.pid,
      host: os.hostname(),
      started_at: new Date().toISOString(),
      boot_id: systemProbe.bootId() ?? undefined,
      start_ticks: systemProbe.startTicks(process.pid) ?? undefined,
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, "wx");
        writeSync(fd, holder);
        fsyncSync(fd);
        this.lockFd = fd;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        let text = "";
        let info: LockInfo = {};
        try {
          text = readFileSync(this.lockPath, "utf8");
          info = JSON.parse(text) as LockInfo;
        } catch { /* unreadable lock */ }
        const reason = staleLockReason(info, os.hostname(), systemProbe);
        if (reason === null || attempt > 0) throw new StoreBusyError(this.lockPath, `${info.host ?? "?"}:${info.pid ?? "?"}`);
        // A process that simply ended leaves its lock behind, and that lock goes as before.
        // Any other reason means something is running under the holder's id, so the lock
        // is written down before it is replaced.
        if (reason !== LOCK_HOLDER_ENDED) this.quarantine(`stale lock: ${reason}`, Buffer.from(text));
        unlinkSync(this.lockPath);
      }
    }
  }

  private quarantine(reason: string, bytes: Buffer): void {
    const entry = { at: new Date().toISOString(), reason, text: bytes.toString("utf8") };
    const fd = openSync(path.join(this.dir, "quarantine.jsonl"), "a");
    try {
      writeSync(fd, JSON.stringify(entry) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private truncateTo(length: number): void {
    const fd = openSync(this.logPath, "r+");
    try {
      ftruncateSync(fd, length);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  private repairTail(): void {
    if (!existsSync(this.logPath)) return;
    let buf = readFileSync(this.logPath);
    const lastNewline = buf.lastIndexOf(0x0a);
    if (lastNewline !== buf.length - 1) {
      this.quarantine("torn write: last line has no final newline", buf.subarray(lastNewline + 1));
      this.truncateTo(lastNewline + 1);
      buf = buf.subarray(0, lastNewline + 1);
    }
    if (buf.length === 0) return;
    const prevNewline = buf.lastIndexOf(0x0a, buf.length - 2);
    const lastLine = buf.subarray(prevNewline + 1, buf.length - 1);
    try {
      JSON.parse(lastLine.toString("utf8"));
    } catch {
      this.quarantine("torn write: last line doesn't parse", lastLine);
      this.truncateTo(prevNewline + 1);
    }
  }

  private load(): void {
    this.events = [];
    this.byOp.clear();
    if (!existsSync(this.logPath)) return;
    const lines = readFileSync(this.logPath, "utf8").split("\n");
    lines.pop(); // the text after the final newline is empty after repairTail
    for (const [i, line] of lines.entries()) {
      let e: StoredEvent;
      try {
        e = JSON.parse(line) as StoredEvent;
      } catch {
        throw new CorruptStoreError(`events.jsonl line ${i + 1} doesn't parse and isn't the last line`);
      }
      this.events.push(e);
      if (e.op_id) this.byOp.set(e.op_id, e);
    }
  }
}
