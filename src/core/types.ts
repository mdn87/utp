// Shapes shared by the engine, the service, and the client.

import type { BlindComparison } from "./blind.js";
import type { ReviewArtifact } from "./review-artifact.js";

export const KINDS = ["choose", "approve", "handoff", "clarify", "accept", "assumptions", "notice", "judge", "revisit"] as const;
export type Kind = (typeof KINDS)[number];

export const DURABLE_INTENTS = [
  "deployment",
  "destructive",
  "credentials",
  "external_system",
  "schedule_install",
  "project_policy",
] as const;
export const RUNTIME_INTENTS = [
  "runtime_tool_call",
  "shell_command",
  "sandbox_escalation",
  "launcher_delegation",
] as const;
export const REQUEST_INTENTS = [...DURABLE_INTENTS, ...RUNTIME_INTENTS] as const;
export type DurableIntent = (typeof DURABLE_INTENTS)[number];
export type RuntimeIntent = (typeof RUNTIME_INTENTS)[number];
export type RequestIntent = (typeof REQUEST_INTENTS)[number];
export type SuggestedLane = "native_permission" | "session_chat" | "utp";

/** The three answers a revisit card offers, which are also its option ids. */
export const REVISIT_OUTCOMES = ["keep", "amend", "reverse"] as const;
export type RevisitOutcome = (typeof REVISIT_OUTCOMES)[number];

/** What a revisit card says about the logged decision it reconsiders. */
export interface RevisitSpec {
  /** The earlier decision's request id, with or without @revision. */
  decision: string;
  original_basis: string;
  change: string;
}

export interface Authorization {
  action: string;
  target: string;
  scope: string;
  expected_effect?: string;
}

export interface OptionSpec {
  id: string;
  label: string;
  consequence: string;
  agent_next?: string;
  authorization?: Authorization;
  narrower_than?: string;
}

export interface EvidenceItem {
  claim: string;
  kind: string;
  source: string;
  date: string;
}

export interface HandoffStep {
  id: string;
  actor: string;
  machine: string;
  shell: string;
  command: string;
  expected_result: string;
  tested: boolean;
  why_person: string;
  agent_next?: string;
}

export interface AcceptanceGoal {
  id: string;
  goal: string;
  coverage: "covered" | "partly_covered" | "not_covered";
  evidence: EvidenceItem[];
}

export interface AssumptionItem {
  id: string;
  statement: string;
  consequence: string;
}

export type RequestPreview = { label: string } & (
  { text: string }
  | { media_type: "image/png" | "image/jpeg" | "image/webp" | "video/mp4"; data: string }
);

export interface DefaultEligibility {
  local: true;
  scope_delta: "none";
  undo: string;
  authority: string;
  size: "small" | "larger-technical";
  panel?: { requested_by_person: true; finding: string };
}

export interface DefaultNotice {
  request_id: string;
  revision: number;
  question: string;
  option: string;
  option_label?: string;
  undo?: string;
  options?: { id: string; label: string }[];
  conflict: boolean;
}

export interface SkipRule {
  card: string;
  option: string;
  reason?: string;
}

export interface ReviewIntent {
  /** Short name the author intends to show in a notification. */
  task_title?: string;
  asked: string;
  already_done?: string;
  doing: string;
  scope_delta: "none" | Record<"narrowed" | "deferred" | "added", { item: string; reason: string }[]>;
  shared_glossary?: Record<string, string>;
  shared_evidence?: EvidenceItem[];
}

export interface RequestBody {
  artifact?: ReviewArtifact;
  /** Optional author-supplied label used by other cards in a review draft. */
  id?: string;
  /** Optional request-level scope declaration; informational only and never grants authority. */
  request_intent?: RequestIntent;
  kind: Kind;
  category?: string;
  question: string;
  summary?: string;
  why_now: string;
  options?: OptionSpec[];
  recommendation?: { option: string; because: string; preserves?: string; bolder_alternative?: string };
  default?: { option: string; consequence: string; eligibility?: DefaultEligibility };
  glossary?: Record<string, string>;
  waivers?: { rule: string; reason: string }[];
  narrowing_reason?: string;
  evidence?: EvidenceItem[];
  steps?: HandoffStep[];
  goals?: AcceptanceGoal[];
  assumptions?: AssumptionItem[];
  previews?: RequestPreview[];
  blind?: BlindComparison;
  /** Original choices in an already-anonymous study. The first verified selection is final. */
  sealed_ballot?: { note_limit: number; repeat_test?: true };
  revisit?: RevisitSpec;
  stakes: { reversibility: "easy" | "costly" | "one_way" };
  level: 0 | 1 | 2 | 3;
  level_reason: string;
  tags?: string[];
  related?: string[];
  dedupe_key?: string;
  depends_on?: string[];
  skip_if?: SkipRule[];
  basis?: { files?: string[] };
  expires_at?: string;
  origin?: { agent?: string; platform?: string; session?: string };
  notes?: string;
}

export interface ClarificationRequest {
  at: string;
  channel: string;
  note?: string;
  outcome?: "unsure" | "needs_clarification";
}

/** How sure UTP is that an answer came from the person. */
export type Verified = "channel" | "transcript" | "none";

export type Disposition = "answered_elsewhere" | "no_longer_matters";

export const SURENESS = ["sure", "leaning", "unsure"] as const;
export const CLARITY_FEEDBACK = {
  clear: "Clear",
  needed_more: "Needed more",
  too_much: "Too much",
  wrong_options: "Wrong options",
} as const;

export interface AnswerRecord {
  value: string | null;
  custom?: string;
  items?: Record<string, string>;
  details?: Record<string, string>;
  disposition?: Disposition;
  sureness?: (typeof SURENESS)[number];
  feedback?: string;
  active_response_ms?: number;
  ratings?: { a: number; b: number };
  repeat_test?: boolean;
  note?: string;
  /** The person's words, quoted verbatim, when the answer came from the conversation. */
  quote?: string;
  /** The reply named the card or the action, so it can't land on the wrong card. */
  addressed?: boolean;
  presentation_id?: string;
  source_turn?: string;
  /** A person's explicitly enumerated subset of an offered authorization. */
  authorization?: Authorization;
  channel: string;
  verified: Verified;
  machine: string;
  session: string;
  at: string;
}

export type GrantStatus = "active" | "used" | "done" | "revoked" | "expired" | "released" | "taken_over";

export interface Grant {
  id: string;
  request_id: string;
  revision: number;
  owner: Actor;
  epoch: number;
  issued_at: string;
  lease_until: string;
  from_default: boolean;
  option: string;
  authorization: Authorization;
  base_authorization?: Authorization;
  provenance: Verified;
  status: GrantStatus;
  used_at?: string;
}

export interface Actor {
  machine: string;
  session: string;
}

/** Exit codes, from docs/concept/lifecycle.md ("Command-line contract"). */
export const EXIT = {
  OK: 0,
  WAITING: 10,
  STALE: 11,
  CANCELLED: 12,
  EXPIRED: 13,
  LATE_CONFLICT: 14,
  DEFAULT_CLAIMED: 15,
  ANSWER_FIRST: 16,
  REVOKED: 17,
  PROVENANCE: 18,
  NOT_ALLOWED: 19,
  CHECK_FAILED: 20,
  NEEDS_CLARIFICATION: 21,
  BUSY: 30,
  EPOCH: 31,
  UNREACHABLE: 32,
  NOT_FOUND: 40,
  OTHER: 1,
} as const;

export interface OpResult {
  code: number;
  message?: string;
  [key: string]: unknown;
}
