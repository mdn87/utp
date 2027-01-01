// Client side of the service: the machine's config (~/.utp/config.json, or
// $UTP_HOME/config.json) and one call per operation. Every failure to reach
// the service becomes exit code 32 with the likely causes.

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { EXIT, type OpResult } from "../core/types.js";

export interface ClientConfig {
  server: string;
  token: string;
}

let proxy: { dispatcher: unknown } | undefined;

function proxyOptions(): { dispatcher: unknown } | undefined {
  if (!["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY"].some((name) => process.env[name])) return undefined;
  if (!proxy) {
    const tooling = process.env.UTP_TOOLING_DIR;
    const require = createRequire(tooling ? path.resolve(tooling, "package.json") : import.meta.url);
    const { EnvHttpProxyAgent } = require("undici") as { EnvHttpProxyAgent: new () => unknown };
    proxy = { dispatcher: new EnvHttpProxyAgent() };
  }
  return proxy;
}

export class CliError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export function utpHome(): string {
  return process.env.UTP_HOME || path.join(os.homedir(), ".utp");
}

export function currentSession(env: NodeJS.ProcessEnv = process.env): string {
  const { UTP_SESSION, CODEX_THREAD_ID, ANTIGRAVITY_CONVERSATION_ID } = env;
  if (UTP_SESSION?.trim()) return UTP_SESSION.trim();
  // A nested agent can inherit the launcher's ID alongside its own.
  if (CODEX_THREAD_ID && ANTIGRAVITY_CONVERSATION_ID && CODEX_THREAD_ID !== ANTIGRAVITY_CONVERSATION_ID) return "default";
  const native = CODEX_THREAD_ID || ANTIGRAVITY_CONVERSATION_ID;
  return native && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(native) ? native : "default";
}

function sanitizeDisableReason(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 200) : undefined;
}

export function sessionDisableFile(session: string, home = utpHome()): string {
  const digest = createHash("sha256").update(`utp-session-disable-v1:${session}`).digest("hex");
  return path.join(home, "disabled-sessions", `${digest}.json`);
}

export function checkSessionDisabled(
  nowMs = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
  home = utpHome(),
): OpResult | undefined {
  const raw = env.UTP_DISABLED;
  if (raw !== undefined && raw !== "" && raw !== "0") {
    if (raw === "1") {
      const reason = sanitizeDisableReason(env.UTP_DISABLE_REASON);
      return {
        code: EXIT.NOT_ALLOWED,
        rule: "P01-session-disabled",
        suggested_lane: "session_chat",
        source: "env",
        ...(reason ? { reason } : {}),
        message: reason
          ? `UTP card creation is disabled for this session (${reason}). Keep the response in session (suggested_lane: session_chat); actions requiring a verified grant must still wait.`
          : "UTP card creation is disabled for this session (UTP_DISABLED=1). Keep the response in session (suggested_lane: session_chat); actions requiring a verified grant must still wait.",
      };
    }
    return {
      code: EXIT.NOT_ALLOWED,
      rule: "P01-invalid-disable-config",
      suggested_lane: "session_chat",
      message: "UTP_DISABLED must be unset, empty, 0, or 1; refusing this write operation so a misspelt opt-out cannot open UTP cards silently.",
    };
  }
  const session = currentSession(env);
  if (session === "default") return undefined;
  const recordPath = sessionDisableFile(session, home);
  if (!existsSync(recordPath)) return undefined;
  try {
    const rawText = readFileSync(recordPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    const until = typeof parsed.disabled_until === "string" ? Date.parse(parsed.disabled_until) : NaN;
    if (!Number.isFinite(until)) {
      return {
        code: EXIT.NOT_ALLOWED,
        rule: "P01-invalid-disable-config",
        suggested_lane: "session_chat",
        source: "session_record",
        message: "The session disable record is missing a valid disabled_until timestamp; refusing this write operation so a corrupt opt-out cannot open UTP cards silently.",
      };
    }
    if (until <= nowMs) return undefined;
    const reason = sanitizeDisableReason(parsed.reason);
    return {
      code: EXIT.NOT_ALLOWED,
      rule: "P01-session-disabled",
      suggested_lane: "session_chat",
      source: "session_record",
      disabled_until: parsed.disabled_until,
      ...(reason ? { reason } : {}),
      message: reason
        ? `UTP card creation is paused for this session (${reason}). Keep the response in session (suggested_lane: session_chat); actions requiring a verified grant must still wait.`
        : "UTP card creation is paused for this session. Keep the response in session (suggested_lane: session_chat); actions requiring a verified grant must still wait.",
    };
  } catch {
    return {
      code: EXIT.NOT_ALLOWED,
      rule: "P01-invalid-disable-config",
      suggested_lane: "session_chat",
      source: "session_record",
      message: "The session disable record could not be parsed; refusing this write operation so a corrupt opt-out cannot open UTP cards silently.",
    };
  }
}

export function readConfig(): ClientConfig {
  const file = path.join(utpHome(), "config.json");
  const cfg = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Partial<ClientConfig>) : {};
  const server = process.env.UTP_SERVER || cfg.server;
  if (!server || !cfg.token) {
    throw new CliError(EXIT.UNREACHABLE, "this machine isn't connected to a UTP service yet: create a token on the server with "
      + "utp token create <machine>, then run utp connect <server-url> here with the token on standard input");
  }
  return { server, token: cfg.token };
}

export function writeConfig(cfg: ClientConfig): string {
  const dir = utpHome();
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "config.json");
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows keeps the file private through the user profile's permissions.
  }
  return file;
}

export function unreachableMessage(server: string): string {
  return [
    `can't reach the UTP service at ${server}. Likely causes:`,
    "- the service isn't running: start it on the home server with utp serve",
    "- this agent's sandbox blocks network access: run utp setup <codex|claude|antigravity>",
    "- the address is wrong: check ~/.utp/config.json or UTP_SERVER",
  ].join("\n");
}

export interface CallOptions {
  project?: string;
  opId?: string;
  timeoutMs?: number;
  config?: ClientConfig;
}

export async function call(op: string, args: Record<string, unknown>, opts: CallOptions = {}): Promise<OpResult> {
  const cfg = opts.config ?? readConfig();
  const body = JSON.stringify({
    op, args, session: currentSession(),
    ...(opts.project ? { project: opts.project } : {}),
    ...(opts.opId ? { op_id: opts.opId } : {}),
  });
  let res: Response;
  try {
    const endpoint = new URL(cfg.server);
    endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/v1/${op === "attachment.put" ? "attachment" : "op"}`;
    endpoint.search = "";
    endpoint.hash = "";
    res = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.token}`, "content-type": "application/json" },
      body,
      ...proxyOptions(),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000),
    });
  } catch {
    throw new CliError(EXIT.UNREACHABLE, unreachableMessage(cfg.server));
  }
  if (res.status === 401) {
    throw new CliError(EXIT.OTHER, "the service refused this machine's token; create a new one on the server with "
      + "utp token create <machine>, then run utp connect again");
  }
  let parsed: OpResult | undefined;
  try {
    parsed = JSON.parse(await res.text()) as OpResult;
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed.code !== "number") {
    throw new CliError(EXIT.OTHER, `the service answered HTTP ${res.status} without a result`);
  }
  return parsed;
}
