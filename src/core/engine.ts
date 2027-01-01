// The request engine for one project (docs/concept/lifecycle.md).
//
// Current state is a projection of the event log. load() replays the log
// through apply(), and every live operation commits one event and then runs
// the same apply(), so replayed and live state can't drift apart. Every state
// change goes through move(), which checks the transition table.
//
// Request bodies are stored as content-addressed payloads; answers, grants
// and evidence are small and travel inside their event.

import { randomBytes, randomInt } from "node:crypto";
import { EventEmitter } from "node:events";
import { answerValue, reviewMarkdown, type ReviewView } from "../cli/render.js";
import { followUpCard, matchesHistory, previousDecision, type FollowUpSource, type HistoryCard, type HistoryReview } from "./review-history.js";
import { pinRevisitTarget, isRevisitOutcome, revisitText, type EarlierDecision, type RevisitRecord } from "./revisit.js";
import { hasAttachment, needsEvidencePage } from "./attachment.js";
import { comparePermissions, isViewMode, openArtifact, type ViewMode } from "./review-artifact.js";
import { BALLOT_OPTIONS, isSealedBallot, normalizeBlind, publicJudgment, revealJudgment } from "./blind.js";
import { interpretChat, laterCorrection, withinListedScope, type ChatTurn } from "./conversation.js";
import { checkLaneRules, checkRequest, intentFailure, reviewRequestsHash, validReviewIntent, validTaskTitle } from "./check.js";
import { computeRevisionDiff } from "./diff.js";
import { pinVersion, type DecisionPin, type SavedPin } from "./decision-pins.js";
import type { SharedContext } from "./quality.js";
import { itemAnswerProblem, itemPrompts } from "./items.js";
import { assertTransition, canTransition, TERMINAL, TransitionError, type State } from "./states.js";
import { CorruptStoreError, type EventStore, type StoredEvent } from "./store.js";
import {
  CLARITY_FEEDBACK, EXIT, SURENESS, type Actor, type AnswerRecord, type Authorization, type ClarificationRequest, type DefaultNotice, type Disposition, type Grant, type OpResult,
  type RequestBody, type ReviewIntent, type Verified,
} from "./types.js";

export const GRANT_LEASE_MS = 24 * 60 * 60 * 1000;
export const TAKEOVER_IDLE_MS = 15 * 60 * 1000;
export const OUTCOMES = ["completed", "not-performed", "partial", "different", "unknown"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/** The channels an agent doesn't control. Everything else is recorded as unverified. */
const PERSON_CHANNELS: Readonly<Record<string, Verified>> = { "terminal-review": "channel" };

export class UsageError extends Error {}

type Args = Record<string, unknown>;
type Basis = Record<string, string>;

export interface Rev {
  key: string;
  id: string;
  revision: number;
  body: RequestBody;
  body_sha: string;
  status: State;
  hide_until?: string;
  basis: Basis;
  expected_basis: Basis;
  review_id: string;
  asked_at: string;
  presented_at?: string;
  answer?: AnswerRecord;
  reply_seq?: number;
  reply_presentation?: string;
  clarification?: ClarificationRequest;
  answer_count: number;
  grants: string[];
  flags: string[];
  remaining_scope?: string;
  recovery_authorization?: Authorization;
  default_application?: { grant: string; basis: Basis };
  default_resolution?: "keep" | "redo";
  default_notice_pending?: boolean;
  reconciliations: { at: string; outcome: string; grant: string }[];
  policy?: PolicyRecord;
  stale_changed?: string[];
  applied_evidence?: { action: string; target: string; scope: string; effect: string };
  blind_swapped?: boolean;
}

export interface Req {
  id: string;
  current: number;
  owner: Actor;
  epoch: number;
  observers: Actor[];
  reversals: { at: string; reason: string; tags: string[]; revision?: number }[];
}

export interface Review {
  view?: ViewMode;
  id: string;
  status: "open" | "prepared";
  owner?: Actor;
  items: string[];
  intent?: ReviewIntent;
  follow_up?: FollowUpSource;
  presentations: { id: string; channel: string; at: string; actor?: Actor; items?: string[];
    displayed?: string[]; turn?: string; verified?: Verified; seq: number; other_open?: boolean; acknowledged_at?: string }[];
  page_response_ms?: number;
  delivery?: { questions: number; state: "pending" | "sent" | "resolved" };
  digest?: { at: string; recorded: boolean };
  default_notices?: DefaultNotice[];
}

export interface ReviewDelivery {
  review: string;
  questions: number;
  action: "request" | "resolve";
  task_title?: string;
}

export interface NoticeDigest {
  review: string;
  at: string;
  project_name?: string;
  task_title?: string;
  notices: { id: string; title: string; consequence: string }[];
}

export interface BrowserAnswer {
  id: string;
  revision: number;
  value?: string;
  custom?: string;
  items?: Record<string, string>;
  details?: Record<string, string>;
  disposition?: Disposition;
  note?: string;
  hide_until?: string;
  clarify_note?: string;
  sureness?: string;
  feedback?: string;
  ratings?: { a: number; b: number };
  repeat_test?: boolean;
}

export type RecordedBrowserAnswer = {
  id: string;
  revision: number;
  answer: AnswerRecord;
};

export interface BrowserBatchReceipt {
  answers: RecordedBrowserAnswer[];
  hidden: { id: string; revision: number; until: string }[];
  clarifications: { id: string; revision: number; clarification: ClarificationRequest }[];
}

export interface RecentCardSummary {
  id: string;
  revision: number;
  question: string;
  status: State;
  answer_summary?: string;
  editable: boolean;
  applied_evidence?: { action: string; target: string; scope: string; effect: string };
  flags: string[];
}

export interface RecentReviewSummary {
  review_id: string;
  task_title?: string;
  updated_at: string;
  owner?: Actor;
  editable_count: number;
  cards: RecentCardSummary[];
}

export interface ResumeCardPacket {
  id: string;
  revision: number;
  review_id: string;
  kind: RequestBody["kind"];
  level: RequestBody["level"];
  question: string;
  status: State;
  owner: Actor;
  answer: AnswerRecord | null;
  authorization: Authorization | null;
  clarification?: ClarificationRequest;
  hidden_until?: string;
  stale_files: string[];
  needs_takeover: boolean;
  next_action: string;
}

export interface DecisionLogEntry {
  id: string;
  revision: number;
  kind: RequestBody["kind"];
  level: RequestBody["level"];
  level_reason?: string;
  policy?: PolicyRecord;
  question: string;
  status: State;
  answer: string | null;
  tags: string[];
  related: string[];
  reversals: Req["reversals"];
  /** Answered revisits of this decision, oldest first. Absent when there are none. */
  revisits?: RevisitRecord[];
  asked_at: string;
  origin_project?: string;
  archived?: true;
}

interface SearchableDecision {
  entry: DecisionLogEntry;
  searchText: string;
}

interface DecisionArchive {
  origin: string;
  sequence: number;
  decisions: SearchableDecision[];
}

interface PolicyRecord {
  reversal_ids: string[];
  reversal_reason?: string;
  authority?: { decision_id: string; revision: number; authorization: Authorization } | { instruction: string };
}

const SYSTEM: Actor = { machine: "service", session: "sweep" };
const key = (id: string, revision: number) => `${id}@${revision}`;
const actorKey = (a: Actor) => `${a.machine}\0${a.session}`;
const sameActor = (a: Actor, b: Actor) => a.machine === b.machine && a.session === b.session;
const newId = (prefix: string, at: string) =>
  `${prefix}-${at.slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;
const normalize = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();
const notFound = (ref: unknown): OpResult => ({
  code: EXIT.NOT_FOUND, message: `nothing named ${String(ref)} in this project`,
});

function str(a: Args, name: string): string {
  const v = a[name];
  if (typeof v !== "string" || v.trim() === "") throw new UsageError(`${name} is required`);
  return v;
}

function optStr(a: Args, name: string): string | undefined {
  const v = a[name];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new UsageError(`${name} must be text`);
  return v;
}

function textList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((s) => typeof s === "string" && s.trim())) {
    throw new UsageError(`${field} must be a list of nonempty strings`);
  }
  return value;
}

function exactAuthorization(a: Authorization, b: Authorization): boolean {
  return sameAuthorization(a, b) && a.expected_effect === b.expected_effect;
}

function effectArg(input: unknown): Authorization {
  if (!input || typeof input !== "object") throw new UsageError("supply the action, target and scope to reuse an answer");
  const a = input as Args;
  return { action: str(a, "action"), target: str(a, "target"), scope: str(a, "scope"),
    ...(a.expected_effect === undefined ? {} : { expected_effect: str(a, "expected_effect") }) };
}

function basisArg(v: unknown): Basis | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) throw new UsageError("basis must map each path to its fingerprint");
  for (const [p, s] of Object.entries(v)) {
    if (typeof s !== "string") throw new UsageError(`the fingerprint for ${p} must be text`);
  }
  return v as Basis;
}

function contentKey(body: RequestBody, basis: Basis): string {
  const sorted = (o: object | undefined) => (o ? Object.entries(o).sort(([a], [b]) => a.localeCompare(b)) : null);
  return JSON.stringify({
    kind: body.kind,
    draft_id: body.id ?? null,
    depends_on: body.depends_on ?? [],
    category: body.category ?? null,
    question: normalize(body.question),
    why_now: normalize(body.why_now),
    summary: body.summary ? normalize(body.summary) : null,
    notes: body.notes ?? null,
    previews: Array.isArray(body.previews) ? body.previews.map(sorted) : [],
    evidence: body.evidence?.map(sorted) ?? [],
    ...(body.artifact ? { artifact: sorted(body.artifact) } : {}),
    ...(body.request_intent ? { request_intent: body.request_intent } : {}),
    glossary: sorted(body.glossary),
    recommendation: sorted(body.recommendation),
    waivers: body.waivers?.map(sorted) ?? [],
    narrowing_reason: body.narrowing_reason ?? null,
    options: (body.options ?? []).map((o) => [o.id, normalize(o.label), normalize(o.consequence), sorted(o.authorization), o.narrower_than ?? null]),
    steps: Array.isArray(body.steps) ? body.steps.map(sorted) : [],
    goals: Array.isArray(body.goals) ? body.goals.map(sorted) : [],
    assumptions: Array.isArray(body.assumptions) ? body.assumptions.map(sorted) : [],
    blind: sorted(body.blind),
    revisit: sorted(body.revisit),
    default: sorted(body.default),
    basis: sorted(basis),
  });
}

function blindBody(body: RequestBody): RequestBody {
  if (body.kind !== "judge") return body;
  const blind = normalizeBlind(body.blind);
  if (typeof blind === "string") throw new UsageError(blind);
  return { ...body, blind };
}

export function ballotContent(answer: Pick<AnswerRecord, "value" | "note" | "ratings" | "repeat_test" | "feedback" | "sureness">): string {
  const { value, note, ratings, repeat_test, feedback, sureness } = answer;
  return JSON.stringify({ value: value ?? null, note: note?.trim() || undefined, ratings, repeat_test, feedback, sureness });
}

function strongProvenance(a: AnswerRecord): boolean {
  return a.verified === "channel" || (a.verified === "transcript" && a.addressed === true);
}

function sameTarget(a: Authorization, b: Authorization): boolean {
  return a.action === b.action && a.target === b.target;
}

function sameAuthorization(a: Authorization, b: Authorization): boolean {
  return sameTarget(a, b) && a.scope === b.scope;
}

function eligibleDefault(body: RequestBody): { option: string; authorization: Authorization } | undefined {
  const declared = body.default;
  const eligibility = declared?.eligibility;
  const text = (value: unknown): boolean => typeof value === "string" && value.trim().length > 0;
  if (!declared || !eligibility || body.level !== 2 || body.stakes.reversibility !== "easy"
      || (body.kind !== "choose" && body.kind !== "clarify")
      || !["approach", "priority", "process"].includes(body.category ?? "")
      || eligibility.local !== true || eligibility.scope_delta !== "none"
      || !text(eligibility.undo) || !text(eligibility.authority)) return undefined;
  if (eligibility.size !== "small" && (eligibility.size !== "larger-technical"
      || eligibility.panel?.requested_by_person !== true || !text(eligibility.panel.finding))) return undefined;
  const authorization = body.options?.find((option) => option.id === declared.option)?.authorization;
  return authorization ? { option: declared.option, authorization } : undefined;
}

function contradictsDefault(answer: AnswerRecord | undefined, grant: Grant): boolean {
  return !!answer && !answer.disposition && (answer.value !== grant.option ||
    (!!answer.authorization && !sameAuthorization(answer.authorization, grant.base_authorization ?? grant.authorization)));
}

export class Engine {
  /** Emits "commit" after each committed event; the service uses it to wake waiters. */
  readonly events = new EventEmitter().setMaxListeners(0);
  private readonly reqs = new Map<string, Req>();
  private readonly revs = new Map<string, Rev>();
  private readonly reviews = new Map<string, Review>();
  private readonly pins = new Map<string, SavedPin>();
  private readonly grants = new Map<string, Grant>();
  private readonly archives = new Map<string, DecisionArchive>();
  private readonly routineCounts = new Map<string, number>();
  private readonly openReviews = new Map<string, string>();
  /** Answered revisits by the decision they reconsidered. Rebuilt after any event. */
  private revisitCache?: Map<string, RevisitRecord[]>;

  constructor(
    private readonly store: EventStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Rebuilds the projection from the log. Call once, after store.open(). */
  load(): void {
    for (const e of this.store.all()) this.apply(e);
  }

  reviewDeliveries(): ReviewDelivery[] {
    this.sweep();
    return [...this.reviews.values()].flatMap<ReviewDelivery>((review) => {
      if (!review.delivery || review.delivery.state === "resolved") return [];
      if (review.delivery.state === "sent" && review.items.some((ref) => {
        const card = this.revs.get(ref);
        return card && this.isCurrentRev(card) && card.body.kind !== "notice" && !card.answer
          && ["queued", "presented", "hidden", "default_claimed"].includes(card.status);
      })) return [];
      const action = review.delivery.state === "pending" ? "request" : "resolve";
      const title = review.intent?.task_title;
      return [{ review: review.id, questions: review.delivery.questions, action,
        ...(action === "request" && validTaskTitle(title) ? { task_title: title } : {}) }];
    });
  }

  recordDelivery(delivery: ReviewDelivery): void {
    const review = this.reviews.get(delivery.review);
    if (review?.delivery?.state !== (delivery.action === "request" ? "pending" : "sent")) return;
    this.commit("review.delivery", "review.delivery-recorded", SYSTEM, { review_id: review.id,
      state: delivery.action === "request" ? "sent" : "resolved" }, { code: EXIT.OK });
  }

  noticeDigests(projectName?: string): NoticeDigest[] {
    return [...this.reviews.values()].flatMap<NoticeDigest>((review) => {
      if (!review.digest || review.digest.recorded) return [];
      const notices = review.items.flatMap((ref) => {
        const card = this.revs.get(ref);
        if (!card || card.body.kind !== "notice" || !this.isCurrentRev(card) || card.status !== "queued") return [];
        return [{ id: card.id, title: card.body.question, consequence: card.body.why_now }];
      });
      if (!notices.length) return [];
      const title = validTaskTitle(review.intent?.task_title) ? review.intent!.task_title : undefined;
      return [{
        review: review.id, at: review.digest.at, notices,
        ...(projectName ? { project_name: projectName } : {}),
        ...(title ? { task_title: title } : {}),
      }];
    });
  }

  recordDigest(digest: NoticeDigest): void {
    const review = this.reviews.get(digest.review);
    if (review?.digest && !review.digest.recorded) {
      if (digest.notices.length > 0) this.presented({ review: review.id, channel: "morning-report-inbox" }, SYSTEM, undefined, true);
      else this.commit("review.digest", "review.digest-recorded", SYSTEM, { review_id: review.id }, { code: EXIT.OK });
    }
  }

  /** A link's receipt and answers are committed in the same event. */
  browserAnswerReceipt(reviewId: string, opId: string): RecordedBrowserAnswer[] | undefined {
    const event = this.store.findOp(opId);
    if (event?.data.op === "review-page.save" && event.data.review_id === reviewId) return event.data.answers as RecordedBrowserAnswer[];
    return undefined;
  }

  browserBatchReceipt(reviewId: string, opId: string): BrowserBatchReceipt | undefined {
    const event = this.store.findOp(opId);
    if (event?.data.op === "review-page.save" && event.data.review_id === reviewId) {
      return {
        answers: (event.data.answers as RecordedBrowserAnswer[] | undefined) ?? [],
        hidden: (event.data.hidden as { id: string; revision: number; until: string }[] | undefined) ?? [],
        clarifications: (event.data.clarifications as { id: string; revision: number; clarification: ClarificationRequest }[] | undefined) ?? [],
      };
    }
    return undefined;
  }

  /** A browser presentation can save its whole batch in one event. */
  browserPresentation(reviewId: string, presentationOp: string): string | undefined {
    const event = this.store.findOp(presentationOp);
    return event?.type === "review.presented" && event.data.review_id === reviewId && event.data.channel === "review-page"
      ? event.data.presentation_id as string : undefined;
  }

  saveBrowserAnswers(reviewId: string, inputs: readonly BrowserAnswer[], actor: Actor, pageResponseMs: number, opId?: string,
    presentationOp?: string): OpResult {
    this.sweep();
    const review = this.reviews.get(reviewId);
    if (!review || review.status !== "prepared") return notFound(reviewId);
    if (!inputs.length) return { code: EXIT.OTHER, message: "Answer, hide, or clarify at least one card before saving." };
    const at = this.now().toISOString();
    const receipt = presentationOp && this.browserPresentation(reviewId, presentationOp);
    if (presentationOp && !receipt) return { code: EXIT.NOT_ALLOWED, message: "Reopen the page before saving." };
    const answers: RecordedBrowserAnswer[] = [];
    const hidden: { id: string; revision: number; until: string }[] = [];
    const clarifications: { id: string; revision: number; clarification: ClarificationRequest; presentation_id?: string }[] = [];
    try {
      for (const input of inputs) {
        const rev = this.revs.get(key(input.id, input.revision));
        const usedDefault = rev && !rev.answer && this.lastGrant(rev)?.from_default
          && ["default_claimed", "executing", "applied", "outcome_unknown"].includes(rev.status);
        if (!rev || rev.review_id !== reviewId || !this.isCurrentRev(rev)
            || (rev.status !== "presented" && !usedDefault) || rev.body.kind === "notice") {
          return { code: EXIT.REVOKED, message: "a displayed request changed; reopen the review before saving" };
        }
        if (input.hide_until) {
          if (Number.isNaN(Date.parse(input.hide_until))) throw new UsageError("hide_until must be a date and time");
          if (rev.status !== "presented") throw new UsageError(`only a presented request can be hidden; this one is ${rev.status}`);
          hidden.push({ id: rev.id, revision: rev.revision, until: input.hide_until });
          continue;
        }
        if (input.clarify_note) {
          if (!["presented", "default_claimed"].includes(rev.status)) {
            throw new UsageError(`cannot request clarification once the default is ${rev.status}`);
          }
          const clarification: ClarificationRequest = {
            at, channel: "review-page", note: input.clarify_note, outcome: "needs_clarification",
          };
          clarifications.push({ id: rev.id, revision: rev.revision, clarification, ...(receipt ? { presentation_id: receipt } : {}) });
          continue;
        }
        const answer = this.answerRecord(rev, { ...input, channel: "review-page" }, actor, at, true);
        if (receipt) answer.presentation_id = receipt;
        answers.push({ id: rev.id, revision: rev.revision, answer });
      }
    } catch (error) {
      if (error instanceof UsageError) return { code: EXIT.OTHER, message: error.message };
      throw error;
    }
    return this.commit("review-page.save", "review.answered", actor, {
      review_id: reviewId, answers, page_response_ms: pageResponseMs,
      ...(hidden.length ? { hidden } : {}),
      ...(clarifications.length ? { clarifications } : {}),
    }, { code: EXIT.OK, review_id: reviewId, saved: answers.length, hidden: hidden.length, clarifications: clarifications.length }, opId);
  }

  /** Record a browser-verified Keep or Switch decision on an applied default notice. */
  recordBrowserDefaultAction(requestRef: string, optionId: string, actor: Actor): OpResult {
    this.sweep();
    const rev = this.resolve(requestRef);
    const st = rev ? this.effective(rev, this.now().toISOString()) : undefined;
    if (!rev || !this.isCurrentRev(rev) || !rev.default_application || rev.default_resolution
        || (st !== "applied" && st !== "late_conflict")) {
      return { code: EXIT.NOT_ALLOWED, message: "That applied default is no longer active." };
    }
    const at = this.now().toISOString();
    try {
      const answer = this.answerRecord(rev, { value: optionId, channel: "review-page" }, actor, at, true);
      const grant = this.mustGrant(rev.default_application.grant);
      const kept = optionId === grant.option;
      const result: OpResult = { code: EXIT.OK, id: rev.id, revision: rev.revision, answer, kept };
      return this.commit("review-page.default", "answer.recorded", actor,
        { id: rev.id, revision: rev.revision, answer, after_effect: true, clear_default_notice: kept }, result);
    } catch (error) {
      if (error instanceof UsageError) return { code: EXIT.OTHER, message: error.message };
      throw error;
    }
  }

  private preBeginEditable(rev: Rev, st: State): boolean {
    return !isSealedBallot(rev.body) && (st === "answered" || st === "granted") && !rev.remaining_scope && !rev.default_application;
  }

  /** Pre-begin edit or withdraw for an answered or granted card (locks once execution begins). */
  private editAnswer(a: Args, actor: Actor, opId?: string, browser = false): OpResult {
    const requestRef = str(a, "id");
    const rev = this.resolve(requestRef);
    if (!rev || !this.isCurrentRev(rev)) return notFound(requestRef);
    const at = this.now().toISOString();
    const st = this.effective(rev, at);
    if (!this.preBeginEditable(rev, st)) {
      return {
        code: EXIT.NOT_ALLOWED,
        message: isSealedBallot(rev.body)
          ? "Blind ballots are immutable once saved."
          : `Work is already ${st}; answers lock once execution begins.`,
      };
    }
    const op = browser ? "review-page.edit" : "edit";
    const channel = browser ? "review-page" : str(a, "channel");
    if (a.withdraw === true) {
      return this.commit(op, "answer.withdrawn", actor, { id: rev.id, revision: rev.revision },
        { code: EXIT.OK, id: rev.id, revision: rev.revision, withdrawn: true }, opId);
    }
    const clarifyNote = optStr(a, "clarify_note")?.trim();
    if (clarifyNote) {
      const clarification: ClarificationRequest = {
        at, channel, note: clarifyNote, outcome: "needs_clarification",
      };
      return this.commit(op, "request.clarification-requested", actor,
        { id: rev.id, revision: rev.revision, clarification, clear_answer: true },
        { code: EXIT.OK, id: rev.id, revision: rev.revision, clarification }, opId);
    }
    try {
      const answer = this.answerRecord(rev, { ...a, channel }, actor, at, browser);
      return this.commit(op, "answer.recorded", actor,
        { id: rev.id, revision: rev.revision, answer, after_effect: false },
        { code: EXIT.OK, id: rev.id, revision: rev.revision, answer }, opId);
    } catch (error) {
      if (error instanceof UsageError) return { code: EXIT.OTHER, message: error.message };
      throw error;
    }
  }

  /** Pre-begin browser edit or withdraw for an answered or granted card. */
  editBrowserAnswer(requestRef: string, input: {
    withdraw?: boolean;
    value?: string;
    custom?: string;
    note?: string;
    items?: Record<string, string>;
    details?: Record<string, string>;
    clarify_note?: string;
  }, actor: Actor): OpResult {
    this.sweep();
    return this.editAnswer({ id: requestRef, ...input }, actor, undefined, true);
  }

  /** Recent and in-flight prepared reviews for inbox carry-through visibility. */
  recentReviews(limit = 10): RecentReviewSummary[] {
    this.sweep();
    const at = this.now().toISOString();
    const tracked = new Set<State>(["answered", "granted", "executing", "applied", "stale", "outcome_unknown", "late_conflict", "hidden"]);
    const out: RecentReviewSummary[] = [];
    for (const review of this.reviews.values()) {
      if (review.status !== "prepared") continue;
      const cards: RecentCardSummary[] = [];
      let latest = "";
      for (const ref of review.items) {
        const rev = this.revs.get(ref);
        if (!rev || !this.isCurrentRev(rev) || rev.body.kind === "notice") continue;
        const st = this.effective(rev, at);
        if (!tracked.has(st)) continue;
        const ts = rev.answer?.at ?? rev.presented_at ?? rev.asked_at;
        if (ts > latest) latest = ts;
        const vis = this.visibleBody(rev);
        const ansVal = rev.answer ? (
          rev.answer.authorization ? `${rev.answer.authorization.action} ${rev.answer.authorization.target}`
            : rev.answer.disposition ? rev.answer.disposition.replaceAll("_", " ")
            : typeof rev.answer.value === "string"
              ? (vis.options?.find((o) => o.id === rev.answer!.value)?.label ?? rev.answer.value)
            : rev.answer.custom ? `"${rev.answer.custom}"`
            : Object.entries(rev.answer.items ?? {}).map(([k, v]) => `${k}: ${v}`).join(", ")
        ) : undefined;
        cards.push({
          id: rev.id, revision: rev.revision, question: vis.question, status: st,
          ...(ansVal ? { answer_summary: ansVal } : {}),
          editable: this.preBeginEditable(rev, st),
          ...(rev.applied_evidence ? { applied_evidence: rev.applied_evidence } : {}),
          flags: rev.flags,
        });
      }
      if (!cards.length) continue;
      const title = validTaskTitle(review.intent?.task_title) ? review.intent!.task_title : undefined;
      out.push({
        review_id: review.id,
        ...(title ? { task_title: title } : {}),
        updated_at: latest || at,
        ...(review.owner ? { owner: review.owner } : {}),
        editable_count: cards.filter((c) => c.editable).length,
        cards,
      });
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at)).slice(0, limit);
  }
  historyReview(id: string): HistoryReview | undefined {
    const review = this.reviews.get(id);
    if (!review || review.status !== "prepared") return undefined;
    let latest = review.presentations.at(-1)?.at ?? "";
    const cards: HistoryCard[] = review.items.map(ref => {
      const r = this.revs.get(ref)!;
      const body = this.visibleBody(r);
      const at = r.answer?.at ?? r.asked_at;
      if (at > latest) latest = at;
      const reversals = this.reversalsOf(this.reqOf(r)).filter(v => (v.revision ?? 1) === r.revision);
      const revisits = this.revisitsOf(r.id).filter(v => v.revision === r.revision && v.outcome !== "reverse").map(revisitText);
      return { ref, question: body.question, tags: body.tags ?? [], status: this.effective(r, this.now().toISOString()),
        ...(r.answer ? { answer: this.savedAnswer(r, body) } : {}),
        ...(typeof r.answer?.value === "string" ? { option_id: r.answer.value } : {}),
        reversals: reversals.map(v => v.reason), ...(revisits.length ? { revisits } : {}) };
    });
    return { review_id: id, task_title: review.intent?.task_title, updated_at: latest, cards,
      ...(review.follow_up ? { source_review: review.follow_up.review } : {}) };
  }

  searchHistory(query: string): HistoryReview[] {
    const terms = normalize(query).split(/\s+/).filter(Boolean);
    const matches: HistoryReview[] = [];
    for (const id of this.reviews.keys()) {
      const review = this.historyReview(id);
      if (review && matchesHistory(review, terms)) matches.push(review);
    }
    return matches.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.review_id.localeCompare(a.review_id));
  }

  private savedAnswer(rev: Rev, body = this.visibleBody(rev)): string | undefined {
    return rev.answer && [answerValue(rev.answer, body), rev.answer.note].filter(Boolean).join(" — ");
  }

  decisionPins(): DecisionPin[] {
    return [...this.pins.values()].map(pin => {
      const rev = this.revs.get(key(pin.id, pin.revision))!;
      const reasons: DecisionPin["reasons"] = [];
      if (!this.isCurrentRev(rev)) reasons.push("superseded");
      if (this.reversalsOf(this.reqOf(rev)).some(r => (r.revision ?? 1) === rev.revision)) reasons.push("reversed");
      if (this.wasAmended(rev)) reasons.push("amended");
      const answer = this.savedAnswer(rev);
      if (answer === undefined) reasons.push("withdrawn");
      else if (answer !== pin.answer) reasons.push("changed");
      if (rev.status === "stale" || rev.status === "cancelled" || rev.status === "late_conflict") reasons.push(rev.status);
      return { ...pin, stale: reasons.length > 0, reasons };
    }).sort((a, b) => b.pinned_at.localeCompare(a.pinned_at) || a.id.localeCompare(b.id));
  }

  private setPin(op: "pin" | "unpin", a: Args, actor: Actor, opId?: string): OpResult {
    const ref = str(a, "id");
    const rev = this.resolve(ref);
    if (!rev || (ref !== rev.id && ref !== rev.key)) return notFound(ref);
    const existing = this.pins.get(rev.id);
    const result = { code: EXIT.OK, id: rev.id, pinned: op === "pin" };
    const retry = opId ? { input_hash: reviewRequestsHash([a]) } : {};
    if (op === "unpin") {
      if (existing && ((ref !== rev.id && rev.revision !== existing.revision)
          || (a.expected !== undefined && a.expected !== pinVersion(existing)))) {
        return { code: EXIT.NOT_ALLOWED, message: "The pin changed. Open the current pin before removing it." };
      }
      return !existing && !opId ? result : this.commit(op, "decision.unpinned", actor, { id: rev.id, ...retry }, result, opId);
    }
    const answer = this.savedAnswer(rev);
    if (!answer) return { code: EXIT.NOT_ALLOWED, message: "A decision needs a saved answer before you can pin it." };
    if (a.expected !== undefined && a.expected !== reviewRequestsHash([rev.answer])) {
      return { code: EXIT.NOT_ALLOWED, message: "The answer changed. Review it before pinning it." };
    }
    if (existing && existing.revision > rev.revision) {
      return { code: EXIT.NOT_ALLOWED, message: "A newer revision of this decision is already pinned." };
    }
    const previous = existing?.revision === rev.revision ? existing : undefined;
    const note = (optStr(a, "note") ?? previous?.note)?.trim();
    if (note && note.length > 240) throw new UsageError("A pin note can contain up to 240 characters.");
    const same = previous?.answer === answer && previous.note === (note || undefined);
    if (same && !opId) return result;
    const pin: SavedPin = { id: rev.id, revision: rev.revision, review_id: rev.review_id,
      title: this.visibleBody(rev).question, answer, pinned_at: same ? previous.pinned_at : this.now().toISOString(),
      ...(note ? { note } : {}) };
    return this.commit(op, "decision.pinned", actor, { pin, ...retry }, result, opId);
  }

  private followUp(a: Args, actor: Actor, opId?: string): OpResult {
    const source = this.historyReview(str(a, "review"));
    if (!source) return notFound(a.review);
    if (a.version !== undefined && a.version !== reviewRequestsHash(source.cards)) {
      return { code: EXIT.NOT_ALLOWED, message: "The saved review changed. Reload it to see the latest decisions." };
    }
    const refs = textList(a.cards, "cards");
    const selected = source.cards.filter(card => refs.includes(card.ref));
    if (!refs.length || refs.length !== selected.length) throw new UsageError("Select distinct card revisions from this saved review.");
    const ideas = textList(a.ideas, "ideas");
    const proposedTitle = optStr(a, "title")?.trim();
    const title = proposedTitle || Array.from(`Follow-up to ${source.task_title || source.review_id}`).slice(0, 80).join("").trimEnd();
    if (!validTaskTitle(title)) throw new UsageError("Use a single-line title of at most 80 characters.");
    const bodies = selected.map(card => {
      const rev = this.revs.get(card.ref)!;
      return followUpCard(card.question, { id: rev.id, body: this.visibleBody(rev) });
    }).concat(ideas.map(idea => followUpCard(idea.trim())));
    const original = this.reviews.get(source.review_id)!.intent;
    const intent: ReviewIntent = { task_title: title, asked: `Revisit selected cards from ${source.task_title || source.review_id}.`,
      already_done: [`Source review ${source.review_id}`, ...selected.map(c => `${c.ref} · ${c.question} — ${previousDecision(c)}`)].join("\n"),
      doing: "Gather fresh decisions for this round.", scope_delta: "none",
      ...(original?.shared_glossary ? { shared_glossary: original.shared_glossary } : {}),
      ...(original?.shared_evidence ? { shared_evidence: original.shared_evidence } : {}) };
    const failures = bodies.flatMap((body, i) => this.checkCard(body, { glossary: intent.shared_glossary, evidence: intent.shared_evidence })
      .map(issue => ({ ...issue, message: `Card ${i + 1}. ${issue.message}` })));
    if (failures.length) return { code: EXIT.CHECK_FAILED, failures, message: failures.map(f => f.message).join(" ") };
    const at = this.now().toISOString();
    const review_id = newId("V", at);
    const ids = bodies.map(() => newId("R", at));
    const payloads = Object.fromEntries(bodies.map((body, i) => [ids[i]!, body]));
    return this.commit("follow-up", "review.followed-up", actor, { review_id, ids, owner: actor, input_hash: reviewRequestsHash([a]) },
      { code: EXIT.OK, review_id, items: ids.map(id => key(id, 1)) },
      opId, { ...payloads, intent, source: { review: source.review_id, cards: selected } });
  }

  relinkFrom(source: Engine, from: string, to: string, actor: Actor, opId?: string): OpResult {
    const previous = opId ? this.store.findOp(opId) : undefined;
    if (previous) {
      if (previous.data.op === "project.relink" && previous.data.from === from) return previous.result as OpResult;
      return { code: EXIT.OTHER, message: `operation id ${opId} was already used for a different operation` };
    }
    source.sweep();
    this.sweep();
    for (const [id, engine] of [[from, source], [to, this]] as const) {
      if (engine.hasRelinkWork()) {
        return { code: EXIT.NOT_ALLOWED, project: id, message: `Project ${id} has open requests or grants; finish them before relinking.` };
      }
    }

    const inherited = [...source.archives.values(), {
      origin: from, sequence: source.store.all().length, decisions: source.logEntries(),
    }];
    const archives = inherited.filter((archive) =>
      archive.origin !== to && archive.sequence > (this.archives.get(archive.origin)?.sequence ?? -1));
    const result = { code: EXIT.OK, project: to };
    if (!opId && archives.length === 0) return result;
    return this.commit("project.relink", "project.archived", actor, { from }, result, opId, { archives });
  }

  run(op: string, args: Args, actor: Actor, opId?: string, turns?: ChatTurn[]): OpResult {
    try {
      if (opId) {
        const done = this.store.findOp(opId);
        if (done) {
          if (done.data.op !== op) {
            return { code: EXIT.OTHER, message: `operation id ${opId} was already used for ${String(done.data.op)}` };
          }
          if (op === "follow-up" && done.data.input_hash !== reviewRequestsHash([args])) {
            return { code: EXIT.NOT_ALLOWED, message: "This follow-up was already submitted with different selections." };
          }
          if ((op === "pin" || op === "unpin") && done.data.input_hash !== reviewRequestsHash([args])) {
            return { code: EXIT.NOT_ALLOWED, message: "This pin operation was already submitted with different details." };
          }
          return done.result as OpResult;
        }
      }
      this.sweep();
      switch (op) {
        case "ask": return this.ask(args, actor, opId);
        case "consider": return this.decide(args, actor, false);
        case "decide": return this.decide(args, actor, true, opId);
        case "flush": return this.flush(actor, opId, args);
        case "presented": return this.presented(args, actor, opId, false, turns);
        case "answer": return this.answer(args, actor, opId, turns);
        case "edit": return this.editAnswer(args, actor, opId, false);
        case "wait": return this.wait(args, actor, opId);
        case "claim-default": return this.claimDefault(args, actor, opId);
        case "resolve-late": return this.resolveLate(args, actor, opId);
        case "begin": return this.begin(args, actor, opId);
        case "applied": return this.applied(args, actor, opId);
        case "reconcile": return this.reconcile(args, actor, opId);
        case "revise": return this.revise(args, actor, opId);
        case "cancel": return this.cancel(args, actor, opId);
        case "release": return this.release(args, actor, opId);
        case "takeover": return this.takeover(args, actor, opId);
        case "reverse": return this.reverse(args, actor, opId);
        case "show": return this.show(args);
        case "status": return this.status(actor);
        case "log": return this.log(args);
        case "recent": return { code: EXIT.OK, reviews: this.recentReviews() };
        case "history": return { code: EXIT.OK, reviews: this.searchHistory(optStr(args, "query") ?? "") };
        case "pin":
        case "unpin": return this.setPin(op, args, actor, opId);
        case "pins": return { code: EXIT.OK, pins: this.decisionPins() };
        case "inbox": {
          const status = this.status(actor);
          const drafts = new Set(status.open_reviews);
          const requests = status.requests.filter(r => !drafts.has(r.review_id) && r.kind !== "notice"
            && ["queued", "presented", "default_claimed"].includes(r.status));
          return { code: EXIT.OK, pins: this.decisionPins(), requests };
        }
        case "follow-up": return this.followUp(args, actor, opId);
        case "resume": return this.resume(args, actor);
        case "closeout.deliver": return this.deliverCloseoutNotices(args, actor, opId);
        default: return { code: EXIT.OTHER, message: `unknown operation: ${op}` };
      }
    } catch (e) {
      if (e instanceof UsageError) return { code: EXIT.OTHER, message: e.message };
      if (e instanceof TransitionError) return { code: EXIT.NOT_ALLOWED, message: e.message };
      throw e;
    }
  }

  // ---- operations -------------------------------------------------------

  private decide(a: Args, actor: Actor, record: boolean, opId?: string): OpResult {
    const proposed = a.level;
    if (proposed === 0) {
      const category = str(a, "category");
      if (!/^[a-z][a-z0-9_-]{0,39}$/.test(category)) throw new UsageError("use a short category such as formatting");
      const result = { code: EXIT.OK, level: 0, category, count: (this.routineCounts.get(category) ?? 0) + Number(record) };
      return record ? this.commit("decide", "policy.routine", actor, { category }, result, opId) : result;
    }
    if (proposed !== 1 && proposed !== 2 && proposed !== 3) throw new UsageError("level must be 0, 1, 2 or 3");
    const input = a.body as RequestBody | undefined;
    const tags = [...new Set([...textList(input?.tags, "body.tags"), ...textList(a.tags, "tags")])];
    const related = [...new Set([...textList(input?.related, "body.related"), ...textList(a.related, "related")])];
    const entries = this.decisionHistory().map(({ entry }) => entry);
    const reversals = entries.filter((e) => e.reversals.length && (related.includes(e.id) || e.related.some((id) => related.includes(id))
      || [...e.tags, ...e.reversals.flatMap((r) => r.tags)].some((tag) => tags.includes(tag))));
    const reversal_reason = optStr(a, "reversal_reason")?.trim();
    const policy: PolicyRecord = { reversal_ids: [...new Set(reversals.map((e) => e.id))],
      ...(reversal_reason ? { reversal_reason } : {}) };
    let level = proposed;
    let useRequest: string | undefined;
    if (a.authority !== undefined) {
      if (!a.authority || typeof a.authority !== "object" || Array.isArray(a.authority)) throw new UsageError("authority must be an object");
      const citation = a.authority as Args;
      const denied = { code: EXIT.NOT_ALLOWED, level, reversals };
      if (citation.decision_id !== undefined) {
        const source = this.resolve(str(citation, "decision_id"));
        const wanted = effectArg(citation.authorization);
        if (!source || !source.answer || !this.isCurrentRev(source) || !["answered", "granted"].includes(source.status)
          || (source.body.expires_at && Date.parse(source.body.expires_at) <= this.now().getTime())
          || this.wasReversed(source) || this.wasAmended(source) || !sameActor(this.reqOf(source).owner, actor)) {
          return { ...denied, message: "the cited answer is unavailable to this session for execution" };
        }
        const authorization = this.authorizationFor(source, source.answer);
        if (!authorization || this.recoveryNeedsNewScope(source, authorization)
          || !exactAuthorization({ ...authorization, scope: source.remaining_scope ?? authorization.scope }, wanted)) {
          return { ...denied, message: "the cited answer does not authorize this exact effect" };
        }
        if ((proposed === 3 || source.body.level === 3) && !strongProvenance(source.answer)) {
          return { ...denied, code: EXIT.PROVENANCE, message: "the cited answer lacks proof for a level-3 effect" };
        }
        policy.authority = { decision_id: source.id, revision: source.revision, authorization: wanted };
        useRequest = source.key;
      } else {
        policy.authority = { instruction: str(citation, "instruction") };
      }
      level = 1;
    }
    const result = { code: EXIT.OK, level, reversals, ...(useRequest ? { use_request: useRequest } : {}) };
    if (!record) return result;
    if (!reversal_reason && reversals.some((prior) => prior.level >= level)) {
      return { ...result, code: EXIT.NOT_ALLOWED, message: "raise the asking level or record why the prior reversal does not change it" };
    }
    if (!input || (level === 1) !== (input.kind === "notice")) {
      throw new UsageError(level === 1 ? "level 1 needs a notice with a consequence" : "levels 2 and 3 need a request to answer");
    }
    const body = { ...input, tags, related, level };
    return this.ask({ body, basis: a.basis }, actor, opId, { policy, result });
  }

  private checkCard(input: unknown, shared?: SharedContext) {
    const failures = checkRequest(input, shared);
    if (!failures.length) {
      const artifact = (input as RequestBody).artifact;
      if (artifact && !hasAttachment(this.store.dir, artifact.source)) {
        failures.push({ rule: "S33-review-artifact", message: "Attach the HTML in this project and use the source returned by utp attach.", waivable: false });
      }
    }
    return failures;
  }

  private ask(a: Args, actor: Actor, opId?: string, decision?: { policy: PolicyRecord; result: OpResult }): OpResult {
    const rawShared = a.shared as SharedContext | undefined;
    const shared: SharedContext | undefined = rawShared && typeof rawShared === "object" && !Array.isArray(rawShared)
      ? {
        ...(rawShared.glossary && typeof rawShared.glossary === "object" && !Array.isArray(rawShared.glossary) ? { glossary: rawShared.glossary } : {}),
        ...(Array.isArray(rawShared.evidence) ? { evidence: rawShared.evidence } : {}),
      } : undefined;
    const failures = this.checkCard(a.body, shared);
    if (failures.length) return { code: EXIT.CHECK_FAILED, failures };
    const body = this.revisitBody(blindBody(a.body as RequestBody));
    if ("code" in body) return body;
    const basis = body.kind === "judge" ? {} : this.basisFor(body, basisArg(a.basis));
    let near: string | undefined;
    if (body.dedupe_key) {
      const ck = contentKey(body, basis);
      for (const req of this.reqs.values()) {
        const rev = this.current(req);
        if (rev.body.dedupe_key !== body.dedupe_key || !this.isOpen(rev)) continue;
        if (rev.body.level !== body.level || contentKey(rev.body, rev.basis) !== ck) {
          near = req.id;
          continue;
        }
        const role = sameActor(req.owner, actor) ? "owner" : "observer";
        const observer = role === "observer" && !req.observers.some((o) => sameActor(o, actor)) ? actor : undefined;
        const result = { ...(decision?.result ?? { code: EXIT.OK }), id: req.id, revision: rev.revision,
          review_id: rev.review_id, attached: true, role };
        if (!decision && !observer) return result;
        return this.commit(decision ? "decide" : "ask", "request.attached", actor,
          { id: req.id, observer, ...(decision ? { policy: decision.policy, level: body.level, level_reason: body.level_reason } : {}) }, result, opId);
      }
    }
    const at = this.now().toISOString();
    const id = newId("R", at);
    const review_id = this.openReviews.get(actorKey(actor)) ?? newId("V", at);
    const result = {
      ...(decision?.result ?? { code: EXIT.OK }), id, revision: 1, review_id, role: "owner", attached: false,
      ...(near ? { near_duplicate: near } : {}),
    };
    return this.commit(decision ? "decide" : "ask", "request.asked", actor,
      { id, revision: 1, basis, review_id, owner: actor, ...(decision ? { policy: decision.policy } : {}),
        ...(body.kind === "judge" ? { blind_swapped: randomInt(2) === 1 } : {}) }, result, opId, { body });
  }

  private flush(actor: Actor, opId: string | undefined, delivery: Args): OpResult {
    const view = delivery.view === undefined ? "auto" : delivery.view;
    if (!isViewMode(view)) return { code: EXIT.CHECK_FAILED, message: "Choose auto, plain or rich for the review view." };
    const requestedReview = typeof delivery.review === "string" ? this.reviews.get(delivery.review) : undefined;
    const ownReviewId = this.openReviews.get(actorKey(actor));
    const review = delivery.review !== undefined
      ? (requestedReview?.status === "open" && (!requestedReview.owner || sameActor(requestedReview.owner, actor)) ? requestedReview : undefined)
      : (ownReviewId ? this.reviews.get(ownReviewId) : undefined);
    const items = review ? review.items.filter((k) => this.revs.get(k)?.status === "queued") : [];
    if (delivery.intent !== undefined && !validReviewIntent(delivery.intent)) {
      return { code: EXIT.CHECK_FAILED, failures: [intentFailure] };
    }
    if ((delivery.review !== undefined && delivery.review !== review?.id)
        || (delivery.requests_hash !== undefined && delivery.requests_hash !== reviewRequestsHash(items.map(k => this.revs.get(k)!.body)))) {
      return { code: EXIT.NOT_ALLOWED, message: "The queued review has changed. Check its cards before attaching this context." };
    }
    if (!review || items.length === 0) {
      if (delivery.intent) return { code: EXIT.NOT_ALLOWED, message: "Queue the cards before attaching their review context." };
      return { code: EXIT.OK, review_id: null, items: [], message: "nothing is queued" };
    }
    const laneFailures = items.flatMap((k) => {
      const card = this.revs.get(k);
      if (!card) return [];
      return checkLaneRules(card.body).map((failure) => ({ ...failure, message: `${card.id}@${card.revision}: ${failure.message}` }));
    });
    if (laneFailures.length) return { code: EXIT.CHECK_FAILED, failures: laneFailures };
    const questions = items.filter((k) => this.revs.get(k)?.body.kind !== "notice").length;
    const needsVerified = items.some((k) => {
      const body = this.revs.get(k)?.body;
      return body !== undefined && body.level === 3 && (body.kind === "approve" || !!body.sealed_ballot || body.options?.some((o) => !!o.authorization));
    });
    const digest = questions === 0 && delivery.digest === true;
    const needsPage = items.some(k => {
      const body = this.revs.get(k)!.body;
      return body.sealed_ballot || needsEvidencePage(body) || comparePermissions(body, view) || (body.kind !== "notice" && openArtifact(body, view));
    });
    const route = digest ? "morning-report" : (questions >= 3 || needsPage) ? "review-page" : "conversation";
    const defaults = digest ? [] : [...this.revs.values()].flatMap((rev): DefaultNotice[] => {
      if (!rev.default_notice_pending || !rev.default_application) return [];
      const grant = this.mustGrant(rev.default_application.grant);
      const optLabel = rev.body.options?.find((o) => o.id === grant.option)?.label;
      const undo = rev.body.default?.eligibility?.undo;
      const options = (rev.body.options ?? []).map((o) => ({ id: o.id, label: o.label }));
      return [{
        request_id: rev.id, revision: rev.revision, question: rev.body.question,
        option: grant.option,
        ...(optLabel ? { option_label: optLabel } : {}),
        ...(undo ? { undo } : {}),
        ...(options.length ? { options } : {}),
        conflict: rev.status === "late_conflict",
      }];
    });
    return this.commit("flush", "review.flushed", actor, { review_id: review.id, default_notices: defaults, view,
      ...(delivery.notify === true && questions ? { notify_questions: questions } : {}), ...(digest ? { digest: true } : {}) },
      { code: EXIT.OK, review_id: review.id, items, route, view, ...(needsVerified ? { needs_verified_channel: true } : {}), ...(digest ? { digest: true } : {}) }, opId,
      delivery.intent ? { intent: delivery.intent } : {});
  }

  private presented(a: Args, actor: Actor, opId?: string, digestDelivered = false, turns?: ChatTurn[]): OpResult {
    const review = this.reviews.get(str(a, "review"));
    if (!review) return notFound(a.review);
    if (review.status !== "prepared") {
      return { code: EXIT.NOT_ALLOWED, message: "this review hasn't been prepared; run utp flush first" };
    }
    const channel = str(a, "channel");
    const at = this.now().toISOString();
    const presentation_id = newId("P", at);
    const available = review.items.filter((k) => {
      const r = this.revs.get(k);
      return r !== undefined && this.isCurrentRev(r) && (this.isOpen(r) || (r.body.kind === "notice" && r.status === "closed"));
    });
    const items = Array.isArray(a.items) ? a.items : available;
    if (!items.length || items.some(k => typeof k !== "string" || !available.includes(k)) || new Set(items).size !== items.length) {
      return { code: EXIT.NOT_ALLOWED, message: "The displayed cards changed. Reopen the review." };
    }
    const displayed = channel === "conversation" ? review.items.filter(k => {
      const rev = this.revs.get(k)!;
      return this.isCurrentRev(rev) && rev.status !== "cancelled";
    }) : items;
    let turn: string | undefined;
    if (channel === "conversation" && turns) {
      const view = this.show({ id: review.id }).review as ReviewView;
      const markdown = reviewMarkdown(view).replace(/\r\n/g, "\n");
      turn = turns.filter(t => t.role === "assistant" && t.text.includes(markdown)).at(-1)?.id;
      if (!turn) return { code: EXIT.NOT_ALLOWED, message: "Show the rendered review in this conversation before recording its presentation." };
      const existing = review.presentations.find(p => p.turn === turn && p.actor && sameActor(p.actor, actor));
      if (existing) return { code: EXIT.OK, review_id: review.id, presentation_id: existing.id, items: existing.items };
    }
    const verified = channel === "conversation" ? (turn ? "transcript" : "none") : undefined;
    const other_open = channel === "conversation" && this.otherChatOpen(review.id, actor);
    return this.commit("presented", "review.presented", actor, { review_id: review.id, presentation_id, channel, items, displayed, turn, verified, other_open,
      ...(digestDelivered ? { digest_delivered: true } : {}) },
      { code: EXIT.OK, review_id: review.id, presentation_id, items }, opId);
  }

  private answer(a: Args, actor: Actor, opId?: string, turns?: ChatTurn[]): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    const at = this.now().toISOString();
    const st = this.effective(rev, at);
    const closed = this.closedResult(st);
    if (closed) return closed;
    if (st === "queued" || st === "draft") {
      return { code: EXIT.NOT_ALLOWED, message: "this request hasn't been presented to the person yet, so an answer can't be bound to it" };
    }
    if (rev.body.kind === "notice") return { code: EXIT.NOT_ALLOWED, message: "notices need no answer" };
    const ref = { id: rev.id, revision: rev.revision };
    if (isSealedBallot(rev.body) && rev.answer) {
      const fixed = { code: EXIT.REVOKED, message: "this blind ballot has already been saved" };
      if (a.withdraw === true || a.hide_until !== undefined || a.clarify === true || a.channel === "conversation") return fixed;
      try {
        const submitted = this.answerRecord(rev, a, actor, at);
        return ballotContent(submitted) === ballotContent(rev.answer)
          ? { code: EXIT.OK, ...ref, answer: rev.answer } : fixed;
      } catch (error) {
        if (error instanceof UsageError) return fixed;
        throw error;
      }
    }
    let chat: Partial<AnswerRecord> | undefined;
    if (a.channel === "conversation" && (a.quote !== undefined || rev.body.level === 3 || a.presentation !== undefined)) {
      const check = this.chatReply(rev, a, actor, turns, opId);
      if ("code" in check) return check;
      chat = check;
      a = { id: rev.key, channel: "conversation", value: chat.value ?? undefined, custom: chat.custom };
    }
    const receiptId = optStr(a, "presentation");
    if (receiptId && !chat && !this.reviews.get(rev.review_id)?.presentations.some(p => p.id === receiptId
        && p.channel === a.channel && p.actor && sameActor(p.actor, actor) && (p.items?.includes(rev.key) ?? true))) {
      return { code: EXIT.NOT_ALLOWED, message: "The answer does not match the displayed card." };
    }
    if (a.clarify === true) {
      if (st !== "presented" && st !== "default_claimed") {
        return { code: EXIT.NOT_ALLOWED, message: "ask for clarification while the request is open for an answer" };
      }
      const channel = str(a, "channel");
      const note = optStr(a, "note")?.trim() || undefined;
      const rawOutcome = optStr(a, "outcome");
      const outcome = rawOutcome === "unsure" || rawOutcome === "needs_clarification" ? rawOutcome : undefined;
      if (rev.clarification && rev.clarification.channel === channel && rev.clarification.note === note && rev.clarification.outcome === outcome) {
        return { code: EXIT.OK, ...ref, clarification: rev.clarification };
      }
      const clarification: ClarificationRequest = { at, channel, ...(note ? { note } : {}), ...(outcome ? { outcome } : {}) };
      return this.commit("answer", "request.clarification-requested", actor, { ...ref, clarification, presentation_id: receiptId },
        { code: EXIT.OK, ...ref, clarification }, opId);
    }
    if (a.withdraw === true) {
      if (!rev.answer) return { code: EXIT.NOT_ALLOWED, message: "there is no answer to withdraw" };
      return this.commit("answer", "answer.withdrawn", actor, ref, { code: EXIT.OK, ...ref, withdrawn: true }, opId);
    }
    const hide = optStr(a, "hide_until");
    if (hide !== undefined) {
      if (Number.isNaN(Date.parse(hide))) throw new UsageError("hide_until must be a date and time");
      if (st !== "presented") return { code: EXIT.NOT_ALLOWED, message: `only a presented request can be hidden; this one is ${st}` };
      return this.commit("answer", "request.hidden", actor, { ...ref, until: hide }, { code: EXIT.OK, ...ref, hidden_until: hide }, opId);
    }
    const answer = this.answerRecord(rev, a, actor, at);
    if (chat) Object.assign(answer, chat);
    else if (receiptId) answer.presentation_id = receiptId;
    const afterEffect = st === "executing" || st === "applied" || st === "outcome_unknown";
    const result: OpResult = { code: EXIT.OK, ...ref, answer };
    if (afterEffect) {
      result.message = "recorded as the current answer; it can't stop the effect already under way, and it governs everything after it";
    }
    return this.commit("answer", "answer.recorded", actor, { ...ref, answer, after_effect: afterEffect }, result, opId);
  }

  private chatReply(rev: Rev, args: Args, actor: Actor, turns: ChatTurn[] | undefined, opId?: string): Partial<AnswerRecord> | OpResult {
    const fallback = { code: EXIT.PROVENANCE, message: `Open utp review ${rev.review_id} in your own terminal or use the review page to confirm this answer.` };
    let quote = optStr(args, "quote")?.replace(/\r\n/g, "\n");
    const review = this.reviews.get(rev.review_id)!;
    const receipt = review.presentations.filter(p => p.items?.includes(rev.key)).at(-1);
    if (!quote || !receipt || receipt.channel !== "conversation" || !receipt.actor || !sameActor(receipt.actor, actor)
        || (args.presentation !== undefined && args.presentation !== receipt.id)) return fallback;
    if (args.id !== rev.key && args.presentation !== receipt.id) {
      return { code: EXIT.NOT_ALLOWED, message: "Name the displayed request ID and revision, or its presentation ID." };
    }
    if ((rev.reply_seq ?? 0) > receipt.seq && rev.reply_presentation !== receipt.id) {
      return { code: EXIT.NOT_ALLOWED, message: "This card received another response. Show its current state before recording a new chat reply." };
    }
    const refs = receipt.displayed ?? receipt.items!;
    const cards = refs.map(k => this.revs.get(k)!);
    const index = refs.indexOf(rev.key);
    if (index < 0) return fallback;
    const otherOpen = receipt.other_open === true || this.otherChatOpen(review.id, actor);
    let source: ChatTurn | undefined;
    let fresh = false;
    let corrected = false;
    if (receipt.turn || turns) {
      const shown = turns?.findIndex(t => t.id === receipt.turn) ?? -1;
      if (shown < 0 || !turns) return fallback;
      const later = turns.slice(shown + 1);
      const newer = later.findIndex(t => t.role === "assistant" && t.text.includes("## Review " + review.id + ":"));
      const window = newer < 0 ? later : later.slice(0, newer);
      const matches = window.filter(t => t.role === "user" && (t.text === quote || t.text + "\n" === quote));
      if (matches.length !== 1) return { code: EXIT.PROVENANCE, message: "Quote one complete person-typed turn after this presentation." };
      source = matches[0]!;
      quote = source.text;
      const pos = later.indexOf(source);
      fresh = pos === 0;
      corrected = !!laterCorrection(later.slice(pos + 1), cards, index, review.id);
      const previous = rev.answer?.source_turn;
      if (previous && later.findIndex(t => t.id === previous) > pos) return fallback;
    }
    const reply = interpretChat(cards, index, quote, fresh && cards.filter(c => c.body.kind !== "notice").length === 1, otherOpen);
    if (reply.elsewhere) return { code: EXIT.NOT_ALLOWED, message: "That reply addresses a different card." };
    const followup = corrected ? "unsure" : reply.followup;
    const consequential = rev.body.level === 3 && (rev.body.kind === "approve" || rev.body.options?.some(o => o.authorization));
    const responseOnly = (reply.value && rev.body.options?.some(o => o.id === reply.value && !o.authorization))
      || (followup === "needs_clarification" && /\?\s*$/.test(quote));
    if (!source && ((consequential && !responseOnly) || (rev.answer && strongProvenance(rev.answer)))) return fallback;
    if (followup) {
      const clarification = { at: this.now().toISOString(), channel: "conversation", note: quote, outcome: followup };
      const message = followup === "unsure" ? "Confirm which card and option you mean." : "Clarify the question or offer a revised scope.";
      return this.commit("answer", "request.clarification-requested", actor, { id: rev.id, revision: rev.revision,
        clarification, chat_reply: true, presentation_id: receipt.id, source_turn: source?.id }, { code: EXIT.WAITING, outcome: followup, message }, opId);
    }
    if (args.value !== undefined && args.value !== reply.value) return { code: EXIT.NOT_ALLOWED, message: "The quoted reply does not select the supplied option." };
    return { value: reply.value ?? null, ...(reply.custom ? { custom: reply.custom } : {}),
      ...(reply.authorization ? { authorization: reply.authorization } : {}), quote, addressed: true,
      verified: source ? "transcript" : "none", presentation_id: receipt.id, ...(source ? { source_turn: source.id } : {}) };
  }

  private otherChatOpen(reviewId: string, actor: Actor): boolean {
    return [...this.reviews.values()].some(v => v.id !== reviewId && v.presentations.some(p => p.channel === "conversation"
      && p.actor && sameActor(p.actor, actor) && p.items?.some(k => {
        const r = this.revs.get(k)!;
        return this.isCurrentRev(r) && r.body.kind !== "notice" && (!r.answer || !!r.clarification) && this.isOpen(r);
      })));
  }

  /** Recheck a still actionable chat answer before issuing or using its grant. */
  async refreshChat(ref: unknown, read: (actor: Actor) => Promise<ChatTurn[] | undefined>): Promise<OpResult | undefined> {
    if (typeof ref !== "string") return;
    const g = this.grants.get(ref);
    const rev = g ? this.revOf(g) : this.resolve(ref);
    const answer = rev?.answer;
    if (!rev || !answer?.source_turn || !answer.quote || !["answered", "granted"].includes(rev.status)) return;
    const actor = { machine: answer.machine, session: answer.session };
    const turns = await read(actor);
    if (rev.answer !== answer || !this.isCurrentRev(rev) || !["answered", "granted"].includes(rev.status)) return;
    const pos = turns?.findIndex(t => t.id === answer.source_turn) ?? -1;
    const receipt = this.reviews.get(rev.review_id)?.presentations.find(p => p.id === answer.presentation_id);
    const refs = receipt?.displayed;
    const unavailable = !turns || pos < 0 || !refs || !turns.some(t => t.id === receipt.turn);
    if (unavailable && (rev.body.level !== 3 || !this.authorizationFor(rev, answer))) return;
    const correction = unavailable ? undefined : laterCorrection(turns.slice(pos + 1), refs.map(k => this.revs.get(k)!), refs.indexOf(rev.key), rev.review_id);
    if (!unavailable && !correction) return;
    const note = unavailable ? "The conversation is unavailable for a final check. Confirm the current choice on the review page or in your own terminal."
      : "A later reply may change this choice. Confirm the current answer.";
    const clarification = { at: this.now().toISOString(), channel: "conversation", note, outcome: "unsure" };
    this.commit("chat.recheck", "request.clarification-requested", actor, { id: rev.id, revision: rev.revision, clarification,
      chat_reply: true, retain_answer: unavailable, presentation_id: answer.presentation_id, source_turn: correction?.id }, { code: EXIT.NEEDS_CLARIFICATION });
    if (unavailable) return { code: EXIT.PROVENANCE, message: note };
  }

  private wait(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    const at = this.now().toISOString();
    const st = this.effective(rev, at);
    if (st === "closed") return { code: EXIT.OK, status: st, message: "a notice needs no answer" };
    const closed = this.closedResult(st);
    if (closed) return { ...closed, status: st };
    if (rev.clarification) return this.clarificationResult(rev);
    if (st === "draft" || st === "queued" || st === "presented" || st === "hidden" || st === "default_claimed") {
      return { code: EXIT.WAITING, status: st };
    }
    const isOwner = sameActor(req.owner, actor);
    const base = { id: rev.id, revision: rev.revision, status: st, answer: rev.answer ?? null, role: isOwner ? "owner" : "observer" };
    const last = this.lastGrant(rev);
    const retired = this.retiredBy(rev);
    if (["answered", "granted"].includes(st) && retired) {
      return { code: EXIT.REVOKED, ...base, message: `this decision was ${retired}; get a current answer before acting` };
    }
    if (a.authority !== undefined) {
      const wanted = effectArg(a.authority);
      const authorized = st === "granted" ? last?.authorization : rev.answer && this.authorizationFor(rev, rev.answer);
      if (!isOwner || !["answered", "granted"].includes(st) || !authorized
        || (rev.body.expires_at && Date.parse(rev.body.expires_at) <= Date.parse(at))
        || !exactAuthorization({ ...authorized, scope: rev.remaining_scope ?? authorized.scope }, wanted)) {
        return { code: EXIT.NOT_ALLOWED, ...base, message: "this session has no current authorization for that exact effect" };
      }
      if ((a.authority_level === 3 || rev.body.level === 3) && (!rev.answer || !strongProvenance(rev.answer))) {
        return { code: EXIT.PROVENANCE, ...base, message: "reused authorization for a level-3 effect needs a verified answer" };
      }
    }
    switch (st) {
      case "late_conflict":
        return { code: EXIT.LATE_CONFLICT, ...base, message: "the person answered differently after the default ran; resolve the conflict before acting" };
      case "outcome_unknown":
        return { code: EXIT.NOT_ALLOWED, ...base, message: "an earlier effect may or may not have happened; record what recovery found with utp reconcile first" };
      case "executing":
      case "applied":
        return { code: EXIT.OK, ...base, grant: isOwner ? (last ?? null) : null };
      case "granted":
        return { code: EXIT.OK, ...base, grant: isOwner ? (last ?? null) : null };
      case "answered":
        break;
      default:
        return { code: EXIT.NOT_ALLOWED, ...base, message: `waiting isn't possible while the request is ${st}` };
    }
    const answer = rev.answer;
    if (!answer) return { code: EXIT.WAITING, ...base };
    const auth = this.authorizationFor(rev, answer);
    if (!auth) return { code: EXIT.OK, ...base, grant: null };
    if (!isOwner) {
      return { code: EXIT.OK, ...base, grant: null, message: "only the request's owner can act on this answer; file your own request to act" };
    }
    if (rev.body.level === 3 && !strongProvenance(answer)) {
      return {
        code: EXIT.PROVENANCE, ...base,
        message: `this answer came through ${answer.channel} with no proof that the person gave it, and the action it authorizes is level 3; ask the person to answer in their own terminal with utp review`,
      };
    }
    if (this.recoveryNeedsNewScope(rev, auth)) {
      return { code: EXIT.NOT_ALLOWED, ...base, message: "the answer changed after a partial effect; reconcile what remains under the current answer" };
    }
    const changed = this.changedBasis(rev, basisArg(a.basis));
    if (changed.length) {
      return this.commit("wait", "request.stale", actor, { id: rev.id, revision: rev.revision, changed, step: "wait" },
        { code: EXIT.STALE, ...base, status: "stale", changed, message: "a precondition changed; re-ask with utp revise" }, opId);
    }
    return this.issueGrant(rev, actor, { option: answer.value ?? "", authorization: auth, provenance: answer.verified, from_default: false },
      { code: EXIT.OK, ...base }, opId);
  }

  private claimDefault(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    const status = this.effective(rev, this.now().toISOString());
    const closed = this.closedResult(status);
    if (closed) return closed;
    const ref = { id: rev.id, revision: rev.revision, status, answer: rev.answer ?? null };
    if (rev.answer) return { code: EXIT.ANSWER_FIRST, ...ref, message: "the person answered before the default was claimed" };
    if (rev.clarification) return this.clarificationResult(rev);
    if (!sameActor(req.owner, actor)) {
      return { code: EXIT.NOT_ALLOWED, ...ref, message: "only the request owner can claim its default" };
    }
    const last = this.lastGrant(rev);
    if (status === "default_claimed" && last?.status === "active") return { code: EXIT.DEFAULT_CLAIMED, ...ref, grant: last };
    const eligible = eligibleDefault(rev.body);
    if (status !== "presented" || !eligible || this.recoveryNeedsNewScope(rev, eligible.authorization)) {
      return { code: EXIT.NOT_ALLOWED, ...ref, message: "this request does not have an eligible default ready to claim" };
    }
    const changed = this.changedBasis(rev, basisArg(a.basis));
    if (changed.length) {
      return this.commit("claim-default", "request.stale", actor, { id: rev.id, revision: rev.revision, changed, step: "claim-default" },
        { code: EXIT.STALE, ...ref, status: "stale", changed, message: "a precondition changed; re-ask with utp revise" }, opId);
    }
    return this.issueGrant(rev, actor, { ...eligible, provenance: "none", from_default: true },
      { code: EXIT.DEFAULT_CLAIMED, ...ref }, opId);
  }

  private clarificationResult(rev: Rev): OpResult {
    return { code: EXIT.NEEDS_CLARIFICATION, id: rev.id, revision: rev.revision, status: rev.status,
      answer: null, clarification: rev.clarification,
      message: "The reviewer asked for an explanation. Clarify the question or its choices and revise the card." };
  }

  private issueGrant(rev: Rev, actor: Actor, source: Pick<Grant, "option" | "authorization" | "provenance" | "from_default">,
    result: OpResult, opId?: string, redoBasis?: Basis): OpResult {
    const at = this.now().toISOString();
    const grant: Grant = {
      ...source,
      id: newId("G", at),
      request_id: rev.id,
      revision: rev.revision,
      owner: actor,
      epoch: this.reqOf(rev).epoch,
      issued_at: at,
      lease_until: new Date(Date.parse(at) + GRANT_LEASE_MS).toISOString(),
      authorization: { ...source.authorization, ...(!redoBasis && rev.remaining_scope ? { scope: rev.remaining_scope } : {}) },
      ...(rev.answer?.authorization || (!redoBasis && rev.remaining_scope) ? { base_authorization: source.authorization } : {}),
      status: "active",
    };
    const op = redoBasis ? "resolve-late" : grant.from_default ? "claim-default" : "wait";
    return this.commit(op, "grant.issued", actor, { grant, ...(redoBasis ? { redo_basis: redoBasis } : {}) },
      { ...result, status: grant.from_default ? "default_claimed" : "granted", grant }, opId);
  }

  private resolveLate(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    if (rev.status !== "late_conflict" || !rev.default_application || !sameActor(req.owner, actor)) {
      return { code: EXIT.NOT_ALLOWED, message: "only the request owner can resolve an open late conflict" };
    }
    const resolution = str(a, "resolution");
    const ref = { id: rev.id, revision: rev.revision };
    if (resolution === "keep") {
      return this.commit("resolve-late", "default.kept", actor, ref, { code: EXIT.OK, ...ref, status: "applied" }, opId);
    }
    if (resolution !== "redo") throw new UsageError("resolution must be keep or redo");
    const answer = rev.answer;
    const authorization = answer && this.authorizationFor(rev, answer);
    if (!answer || !authorization) {
      return { code: EXIT.NOT_ALLOWED, ...ref, message: "the later answer has no authorization for a redo" };
    }
    const basis = rev.default_application.basis;
    const changed = this.changedBasis(rev, basisArg(a.basis), basis);
    if (changed.length) {
      return this.commit("resolve-late", "request.stale", actor, { ...ref, changed, step: "resolve-late" },
        { code: EXIT.STALE, ...ref, status: "stale", changed, message: "the target changed after the default ran; re-ask with utp revise" }, opId);
    }
    return this.issueGrant(rev, actor, { option: answer.value ?? "", authorization, provenance: answer.verified, from_default: false },
      { code: EXIT.OK, ...ref, answer }, opId, basis);
  }

  private begin(a: Args, actor: Actor, opId?: string): OpResult {
    const found = this.grantContext(a);
    if ("code" in found) return found;
    const { g, rev, req } = found;
    const refused = this.grantRefusal(g, rev, req, actor);
    if (refused) return refused;
    const retired = this.retiredBy(rev);
    if (g.status === "active" && retired) {
      return { code: EXIT.REVOKED, grant: g.id, message: `this decision was ${retired}; get a current answer before acting` };
    }
    if (g.status !== "active" || rev.status !== (g.from_default ? "default_claimed" : "granted") || this.lastGrant(rev)?.id !== g.id) {
      return { code: EXIT.NOT_ALLOWED, grant: g.id, message: "this grant was already used; a grant allows one action" };
    }
    const changed = this.changedBasis(rev, basisArg(a.basis));
    if (changed.length) {
      return this.commit("begin", "request.stale", actor, { id: rev.id, revision: rev.revision, changed, step: "begin" },
        { code: EXIT.STALE, grant: g.id, changed, message: "a precondition changed; don't act. Re-ask with utp revise" }, opId);
    }
    return this.commit("begin", "grant.begun", actor, { grant: g.id },
      { code: EXIT.OK, grant: g.id, authorization: g.authorization, lease_until: g.lease_until }, opId);
  }

  private applied(a: Args, actor: Actor, opId?: string): OpResult {
    const found = this.grantContext(a);
    if ("code" in found) return found;
    const { g, rev, req } = found;
    const refused = this.grantRefusal(g, rev, req, actor);
    if (refused) return refused;
    if (g.status === "active") {
      return { code: EXIT.NOT_ALLOWED, grant: g.id, message: "run utp begin immediately before the effect, and utp applied after it" };
    }
    if (g.status !== "used" || rev.status !== "executing") {
      return { code: EXIT.NOT_ALLOWED, grant: g.id, message: rev.status === "outcome_unknown"
        ? "the lease ran out before the effect was recorded; record what happened with utp reconcile"
        : "this grant's outcome is already recorded" };
    }
    const evidence = this.evidenceArg(a.evidence);
    const mismatch = (["action", "target", "scope"] as const)
      .filter((f) => normalize(String(evidence[f])) !== normalize(g.authorization[f]));
    const appliedBasis = g.from_default && !mismatch.length ? this.appliedDefaultBasis(rev, a.applied_basis) : undefined;
    const conflict = appliedBasis && contradictsDefault(rev.answer, g);
    const result: OpResult = {
      code: conflict ? EXIT.LATE_CONFLICT : EXIT.OK,
      grant: g.id, status: mismatch.length ? "outcome_unknown" : conflict ? "late_conflict" : "applied", mismatch,
    };
    if (mismatch.length) {
      result.message = `the reported ${mismatch.join(", ")} differ from what was authorized; the request stays outcome_unknown until utp reconcile records what happened`;
    } else if (conflict) {
      result.message = "the person answered differently after the default began; check the later answer before any further action";
    }
    return this.commit("applied", "grant.applied", actor,
      { grant: g.id, evidence, mismatch, ...(appliedBasis ? { applied_default_basis: appliedBasis } : {}) }, result, opId);
  }

  private reconcile(a: Args, actor: Actor, opId?: string): OpResult {
    const found = this.grantContext(a);
    if ("code" in found) return found;
    const { g, rev } = found;
    const current = rev.answer && this.authorizationFor(rev, rev.answer);
    const updatingScope = a.outcome === "partial" && rev.status === "answered" && g.status === "done"
      && current && this.recoveryNeedsNewScope(rev, current);
    if ((rev.status !== "outcome_unknown" && !updatingScope) || this.lastGrant(rev)?.id !== g.id) {
      return { code: EXIT.NOT_ALLOWED, grant: g.id, message: `there's nothing to reconcile: the request is ${rev.status}` };
    }
    const outcome = str(a, "outcome") as Outcome;
    if (!OUTCOMES.includes(outcome)) throw new UsageError(`outcome must be one of: ${OUTCOMES.join(", ")}`);
    const evidence = this.objArg(a.evidence, "evidence");
    const data: Args = { grant: g.id, outcome, evidence };
    let unanticipated = false;
    if (outcome === "partial") {
      unanticipated = a.unanticipated === true;
      const recovery = basisArg(a.recovery_basis) ?? {};
      const missing = Object.keys(rev.basis).filter((p) => !(p in recovery));
      if (missing.length) throw new UsageError(`the recovery basis needs a fingerprint for ${missing.join(", ")}`);
      const remaining = str(a, "remaining_scope");
      const started = this.authorizationAtGrant(rev, g);
      if (!unanticipated && rev.answer?.authorization && !withinListedScope(remaining, rev.answer.authorization.scope)) {
        return { code: EXIT.NOT_ALLOWED, message: "The remaining entries exceed the person's limited approval. Confirm the remaining scope before continuing." };
      }
      if (!unanticipated && current && !sameAuthorization(started, current)
          && (!sameTarget(started, current) || remaining !== current.scope)) {
        return {
          code: EXIT.NOT_ALLOWED, grant: g.id,
          message: "the answer changed after execution began; confirm the current authorized scope is exactly what remains, or mark the partial effect unanticipated",
        };
      }
      Object.assign(data, {
        recovery_basis: recovery, remaining_scope: remaining, recovery_authorization: current ?? started, unanticipated,
      });
    }
    let status = this.reconcileTarget(rev, outcome, unanticipated);
    if (g.from_default && outcome === "completed") {
      data.applied_default_basis = this.appliedDefaultBasis(rev, a.applied_basis);
      if (contradictsDefault(rev.answer, g)) status = "late_conflict";
    }
    return this.commit("reconcile", "grant.reconciled", actor, data, { code: EXIT.OK, grant: g.id, outcome, status }, opId);
  }

  private revise(a: Args, actor: Actor, opId?: string): OpResult {
    const req = this.reqs.get(str(a, "id").split("@")[0] ?? "");
    if (!req) return notFound(a.id);
    if (!sameActor(req.owner, actor)) {
      return { code: EXIT.NOT_ALLOWED, message: "only the request's owner can revise it; take it over first if the owner is gone" };
    }
    const rev = this.current(req);
    const st = this.effective(rev, this.now().toISOString());
    if (!canTransition(st, "superseded")) {
      return { code: EXIT.NOT_ALLOWED, message: `a ${st} request can't be revised${st === "outcome_unknown" ? "; reconcile it first" : ""}` };
    }
    const failures = this.checkCard(a.body);
    if (failures.length) return { code: EXIT.CHECK_FAILED, failures };
    const body = this.revisitBody(blindBody(a.body as RequestBody));
    if ("code" in body) return body;
    const basis = body.kind === "judge" ? {} : this.basisFor(body, basisArg(a.basis));
    const revision = rev.revision + 1;
    const review_id = this.openReviews.get(actorKey(actor)) ?? newId("V", this.now().toISOString());
    return this.commit("revise", "request.revised", actor, { id: req.id, revision, basis, review_id,
      ...(body.kind === "judge" ? { blind_swapped: randomInt(2) === 1 } : {}) },
      { code: EXIT.OK, id: req.id, revision, review_id, superseded: rev.revision }, opId, { body });
  }

  private cancel(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    if (!sameActor(req.owner, actor)) return { code: EXIT.NOT_ALLOWED, message: "only the request's owner can cancel it" };
    const st = this.effective(rev, this.now().toISOString());
    if (!canTransition(st, "cancelled")) return { code: EXIT.NOT_ALLOWED, message: `a ${st} request can't be cancelled` };
    const reason = optStr(a, "reason");
    return this.commit("cancel", "request.cancelled", actor, { id: rev.id, revision: rev.revision, ...(reason ? { reason } : {}) },
      { code: EXIT.OK, id: rev.id, revision: rev.revision, status: "cancelled" }, opId);
  }

  private release(a: Args, actor: Actor, opId?: string): OpResult {
    const found = this.grantContext(a);
    if ("code" in found) return found;
    const { g } = found;
    if (!sameActor(g.owner, actor)) return { code: EXIT.NOT_ALLOWED, grant: g.id, message: "this grant belongs to another session" };
    if (g.status !== "active") return { code: EXIT.NOT_ALLOWED, grant: g.id, message: `only an unused grant can be released; this one is ${g.status}` };
    return this.commit("release", "grant.released", actor, { grant: g.id }, { code: EXIT.OK, grant: g.id, status: "released" }, opId);
  }

  private takeover(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    const req = this.reqOf(rev);
    if (rev.revision !== req.current) return this.replaced(rev, req);
    if (sameActor(req.owner, actor)) return { code: EXIT.OK, id: req.id, epoch: req.epoch, message: "this session already owns the request" };
    const st = this.effective(rev, this.now().toISOString());
    if (st === "executing") {
      return { code: EXIT.NOT_ALLOWED, message: "a grant is in use; takeover is allowed after its lease runs out and its outcome is reconciled" };
    }
    if (st === "outcome_unknown") return { code: EXIT.NOT_ALLOWED, message: "record what happened with utp reconcile before taking over" };
    if (TERMINAL.has(st) || st === "applied") return { code: EXIT.NOT_ALLOWED, message: `a ${st} request has nothing to take over` };
    const g = this.lastGrant(rev);
    const active = (st === "granted" || st === "default_claimed") && g?.status === "active" ? g : undefined;
    if (active) {
      const idle = this.now().getTime() - Date.parse(active.issued_at);
      if (idle < TAKEOVER_IDLE_MS) {
        return {
          code: EXIT.NOT_ALLOWED,
          retry_after_s: Math.ceil((TAKEOVER_IDLE_MS - idle) / 1000),
          message: "the owner's unused grant has been idle under 15 minutes; takeover is allowed after that, or as soon as the owner releases it",
        };
      }
    }
    const epoch = req.epoch + 1;
    return this.commit("takeover", "request.taken_over", actor,
      { id: req.id, owner: actor, previous: req.owner, epoch, ...(active ? { grant: active.id } : {}) },
      { code: EXIT.OK, id: req.id, epoch, ...(active ? { revoked_grant: active.id } : {}) }, opId);
  }

  private reverse(a: Args, actor: Actor, opId?: string): OpResult {
    const rev = this.resolve(str(a, "id"));
    if (!rev) return notFound(a.id);
    if (!this.isLogged(rev)) {
      return { code: EXIT.NOT_ALLOWED, message: "a reversal needs an answered or applied decision, or a delivered level-1 decision recorded with utp decide" };
    }
    const reason = str(a, "reason");
    const tags = Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === "string") : [];
    return this.commit("reverse", "request.reversed", actor, { id: rev.id, revision: rev.revision, reason, tags },
      { code: EXIT.OK, id: rev.id, revision: rev.revision, reversed: true }, opId);
  }

  private deliverCloseoutNotices(a: Args, actor: Actor, opId?: string): OpResult {
    const ids = textList(a.ids, "ids");
    const delivered: string[] = [];
    for (const ref of ids) {
      const rev = this.resolve(ref);
      if (!rev || !this.isCurrentRev(rev) || rev.body.kind !== "notice" || rev.status !== "queued") continue;
      if (!delivered.includes(rev.key)) delivered.push(rev.key);
    }
    if (!delivered.length) return { code: EXIT.OK, delivered: [] };
    return this.commit("closeout.deliver", "closeout.notices-delivered", actor, { items: delivered, channel: "closeout-report" },
      { code: EXIT.OK, delivered }, opId);
  }

  private resume(a: Args, actor: Actor): OpResult {
    const at = this.now().toISOString();
    const reviewId = optStr(a, "review");
    let revs: Rev[];
    if (reviewId) {
      const v = this.reviews.get(reviewId);
      if (!v) return notFound(reviewId);
      revs = v.items.map((k) => this.revs.get(k)).filter((r): r is Rev => r !== undefined && this.isCurrentRev(r));
    } else {
      revs = [...this.revs.values()].filter((r) => {
        if (!this.isCurrentRev(r) || r.body.kind === "notice") return false;
        const st = this.effective(r, at);
        return !TERMINAL.has(st) && st !== "applied" && st !== "closed";
      });
    }
    const basisFiles = [...new Set(revs.flatMap((r) => r.body.kind === "judge" ? [] : Object.keys(r.expected_basis)))].sort();
    if (a.files_only === true) {
      return { code: EXIT.OK, ...(reviewId ? { review_id: reviewId } : {}), basis_files: basisFiles };
    }
    const supplied = basisArg(a.basis);
    // Order cards so dependencies appear before dependents when inside the same set.
    const byRef = new Map<string, Rev>();
    for (const r of revs) {
      byRef.set(r.id, r);
      byRef.set(r.key, r);
      if (r.body.id) byRef.set(r.body.id, r);
    }
    const ordered: Rev[] = [];
    const seen = new Set<string>();
    const visit = (r: Rev, stack = new Set<string>()) => {
      if (seen.has(r.key) || stack.has(r.key)) return;
      stack.add(r.key);
      for (const dep of r.body.depends_on ?? []) {
        const target = byRef.get(dep);
        if (target && revs.includes(target)) visit(target, stack);
      }
      seen.add(r.key);
      ordered.push(r);
    };
    for (const r of revs) visit(r);

    const cards: ResumeCardPacket[] = ordered.map((r) => {
      const req = this.reqOf(r);
      const st = this.effective(r, at);
      const stale_files = r.body.kind === "judge"
        ? []
        : supplied
          ? Object.keys(r.expected_basis).filter((p) => p in supplied && supplied[p] !== r.expected_basis[p])
          : (r.stale_changed ?? []);
      const auth = r.answer ? (this.authorizationFor(r, r.answer) ?? null) : null;
      const needs_takeover = !sameActor(req.owner, actor)
        && !TERMINAL.has(st) && !["executing", "outcome_unknown", "applied", "closed"].includes(st);
      let next_action: string;
      if (st === "applied" || st === "closed") next_action = "done";
      else if (st === "outcome_unknown") next_action = "reconcile";
      else if (st === "late_conflict") next_action = "resolve_late";
      else if (r.clarification) next_action = "revise_for_clarification";
      else if (stale_files.length > 0 || st === "stale") next_action = "revise_stale";
      else if (TERMINAL.has(st)) next_action = "stopped";
      else if (st === "answered" || st === "granted") {
        next_action = auth ? (needs_takeover ? "takeover_then_wait" : "wait_and_begin") : "continue";
      } else if (st === "executing") next_action = "finish_or_reconcile";
      else if (st === "hidden") next_action = "deferred_until";
      else if (st === "queued" || st === "presented" || st === "default_claimed") next_action = "waiting_on_person";
      else next_action = "stopped";
      return {
        id: r.id, revision: r.revision, review_id: r.review_id, kind: r.body.kind, level: r.body.level,
        question: r.body.question, status: st, owner: req.owner, answer: r.answer ?? null, authorization: auth,
        ...(r.clarification ? { clarification: r.clarification } : {}),
        ...(r.hide_until ? { hidden_until: r.hide_until } : {}),
        stale_files, needs_takeover, next_action,
      };
    });
    return { code: EXIT.OK, ...(reviewId ? { review_id: reviewId } : {}), basis_files: basisFiles, cards };
  }

  private show(a: Args): OpResult {
    const ref = str(a, "id");
    if (ref.startsWith("G-")) {
      const g = this.grants.get(ref);
      if (!g) return notFound(ref);
      return { code: EXIT.OK, grant: g, request: this.view(this.revs.get(key(g.request_id, g.revision)) as Rev) };
    }
    if (ref.startsWith("V-")) {
      const v = this.reviews.get(ref);
      if (!v) return notFound(ref);
      const revList = v.items.map((k) => this.revs.get(k)).filter((r): r is Rev => r !== undefined);
      const items = revList.map((r) => this.view(r));
      const inReview = new Set(revList.flatMap((r) => [r.key, r.id]));
      const resolved_dependencies: Record<string, string> = {};
      for (const r of revList) {
        for (const dep of r.body.depends_on ?? []) {
          if (inReview.has(dep) || dep in resolved_dependencies) continue;
          const target = this.resolve(dep);
          if (target) {
            const ans = target.answer ? (
              typeof target.answer.value === "string"
                ? (target.body.options?.find((o) => o.id === target.answer!.value)?.label ?? target.answer.value)
                : target.answer.custom ? `"${target.answer.custom}"` : undefined
            ) : undefined;
            resolved_dependencies[dep] = `${target.key} · ${target.body.question}${ans ? ` — chose ${ans}` : ""} (${target.body.kind}, level ${target.body.level})`;
          }
        }
      }
      return { code: EXIT.OK, review: { id: v.id, status: v.status, presentations: v.presentations, items,
        ...(v.view ? { view: v.view } : {}),
        ...(v.follow_up ? { follow_up: v.follow_up } : {}),
        ...(v.owner ? { owner: v.owner } : {}),
        ...(v.intent ? { intent: v.intent } : {}),
        ...(v.delivery ? { delivery: v.delivery.state } : {}),
        ...(v.page_response_ms !== undefined ? { page_response_ms: v.page_response_ms } : {}),
        ...(v.default_notices?.length ? { default_notices: v.default_notices } : {}),
        ...(Object.keys(resolved_dependencies).length ? { resolved_dependencies } : {}) } };
    }
    const rev = this.resolve(ref);
    if (!rev) return notFound(ref);
    return { code: EXIT.OK, request: this.view(rev) };
  }

  private status(actor?: Actor) {
    const at = this.now().toISOString();
    const requests = [...this.revs.values()]
      .filter((r) => this.isCurrentRev(r) && this.isOpen(r))
      .map((r) => ({ id: r.id, revision: r.revision, kind: r.body.kind, level: r.body.level, status: this.effective(r, at),
        question: r.body.question, review_id: r.review_id, flags: r.flags, ...(r.clarification ? { clarification: r.clarification } : {}) }));
    const waiting = new Set(["queued", "presented", "hidden"]);
    const reviews = [...this.reviews.values()]
      .filter((v) => v.items.some((k) => {
        const r = this.revs.get(k);
        return r !== undefined && this.isCurrentRev(r) && waiting.has(this.effective(r, at));
      }))
      .map((v) => ({ id: v.id, status: v.status, presentations: v.presentations.length, items: v.items }));
    const open_review = actor ? (this.openReviews.get(actorKey(actor)) ?? null) : (this.openReviews.values().next().value ?? null);
    const open_reviews = [...new Set(this.openReviews.values())];
    return { code: EXIT.OK, requests, reviews, open_review, open_reviews };
  }

  private log(a: Args): OpResult {
    const tags = Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === "string") : [];
    const related = optStr(a, "related");
    const text = optStr(a, "text")?.toLowerCase();
    const kind = optStr(a, "kind");
    const candidates = this.decisionHistory();
    const entries = candidates.filter(({ entry, searchText }) => {
      const allTags = [...entry.tags, ...entry.reversals.flatMap((r) => r.tags)];
      return (!kind || entry.kind === kind)
        && (!tags.length || allTags.some((tag) => tags.includes(tag)))
        && (!related || entry.id === related || entry.related.includes(related))
        && (!text || searchText.includes(text));
    }).map(({ entry }) => entry);
    return { code: EXIT.OK, entries };
  }

  private decisionHistory(): SearchableDecision[] {
    const candidates = this.logEntries();
    for (const archive of this.archives.values()) {
      for (const { entry, searchText } of archive.decisions) {
        candidates.push({ entry: { ...entry, origin_project: archive.origin, archived: true }, searchText });
      }
    }
    return candidates;
  }

  private logEntries(): SearchableDecision[] {
    const at = this.now().toISOString();
    return [...this.reqs.values()].map((req) => {
      const rev = this.current(req);
      const b = this.visibleBody(rev);
      const reversals = this.reversalsOf(req);
      const revisits = this.revisitsOf(req.id);
      return {
        entry: {
          id: req.id, revision: rev.revision, kind: b.kind, level: b.level, level_reason: b.level_reason, question: b.question,
          status: this.effective(rev, at), answer: rev.answer?.value ?? rev.answer?.disposition ?? null,
          tags: b.tags ?? [], related: b.related ?? [], reversals, asked_at: rev.asked_at,
          ...(revisits.length ? { revisits } : {}),
          ...(rev.policy ? { policy: rev.policy } : {}),
        },
        searchText: [b.question, b.why_now, b.notes ?? "", rev.answer?.custom ?? "", rev.answer?.note ?? "",
          ...Object.values(rev.answer?.details ?? {}), ...reversals.map((r) => r.reason),
          b.revisit?.original_basis ?? "", b.revisit?.change ?? "",
          ...revisits.flatMap((v) => [v.change, v.amendment ?? ""])].join(" ").toLowerCase(),
      };
    });
  }

  private hasRelinkWork(): boolean {
    if ([...this.grants.values()].some((grant) => grant.status === "active" || grant.status === "used")) return true;
    return [...this.reqs.values()].some((req) => {
      const rev = this.current(req);
      if (rev.status === "answered" && rev.answer && !this.authorizationFor(rev, rev.answer)) return false;
      return this.isOpen(rev);
    });
  }

  // ---- event application --------------------------------------------------

  private apply(e: StoredEvent): void {
    const d = e.data;
    this.revisitCache = undefined;
    switch (e.type) {
      case "decision.pinned": {
        const pin = d.pin as SavedPin;
        this.pins.set(pin.id, pin);
        break;
      }
      case "decision.unpinned":
        this.pins.delete(d.id as string);
        break;
      case "policy.routine": {
        const category = d.category as string;
        this.routineCounts.set(category, (this.routineCounts.get(category) ?? 0) + 1);
        break;
      }
      case "project.archived": {
        const payload = e.payloads?.archives;
        if (!payload) throw new CorruptStoreError(`archive event ${e.seq} has no snapshot`);
        for (const archive of this.store.getPayload<DecisionArchive[]>(payload)) {
          this.archives.set(archive.origin, archive);
        }
        break;
      }
      case "review.followed-up": {
        const id = d.review_id as string;
        this.reviews.set(id, { id, status: "prepared", items: [], presentations: [], owner: d.owner as Actor,
          intent: this.store.getPayload<ReviewIntent>(e.payloads!.intent!), follow_up: this.store.getPayload<FollowUpSource>(e.payloads!.source!) });
        for (const request of d.ids as string[]) this.addRequest(e, request, e.payloads?.[request]);
        break;
      }
      case "request.asked": {
        this.addRequest(e, d.id as string, e.payloads?.body, d.revision as number);
        break;
      }
      case "request.attached":
        if (d.observer) this.reqs.get(d.id as string)?.observers.push(d.observer as Actor);
        break;
      case "request.revised": {
        const req = this.mustReq(d.id);
        const old = this.current(req);
        this.revoke(old);
        this.move(old, "superseded", e.at);
        req.current = d.revision as number;
        this.addRev(e, req.id, req.current);
        break;
      }
      case "review.flushed": {
        const v = this.reviews.get(d.review_id as string);
        if (!v) throw new CorruptStoreError(`flush of unknown review ${String(d.review_id)}`);
        v.items = v.items.filter((k) => this.revs.get(k)?.status === "queued");
        if (e.payloads?.intent) v.intent = this.store.getPayload<ReviewIntent>(e.payloads.intent);
        if (isViewMode(d.view)) v.view = d.view;
        v.status = "prepared";
        v.default_notices = (d.default_notices as DefaultNotice[] | undefined) ?? [];
        if (typeof d.notify_questions === "number") v.delivery = { questions: d.notify_questions, state: "pending" };
        if (d.digest === true) v.digest = { at: e.at, recorded: false };
        for (const [ownerKey, id] of this.openReviews) if (id === v.id) this.openReviews.delete(ownerKey);
        break;
      }
      case "review.delivery-recorded": {
        const delivery = this.reviews.get(d.review_id as string)?.delivery;
        if (delivery) delivery.state = d.state as "sent" | "resolved";
        break;
      }
      case "review.digest-recorded": {
        const digest = this.reviews.get(d.review_id as string)?.digest;
        if (digest) digest.recorded = true;
        break;
      }
      case "review.presented": {
        const v = this.reviews.get(d.review_id as string);
        if (!v) throw new CorruptStoreError(`presentation of unknown review ${String(d.review_id)}`);
        if (d.digest_delivered === true && v.digest) v.digest.recorded = true;
        for (const notice of v.default_notices ?? []) {
          const rev = this.revs.get(key(notice.request_id, notice.revision));
          if (rev && (rev.status === "late_conflict") === notice.conflict) rev.default_notice_pending = false;
        }
        const items = d.items as string[] | undefined;
        const actor = e.actor?.machine && e.actor.session ? { machine: e.actor.machine, session: e.actor.session } : undefined;
        v.presentations.push({ id: d.presentation_id as string, channel: d.channel as string, at: e.at, seq: e.seq, actor,
          items, displayed: d.displayed as string[] | undefined, turn: d.turn as string | undefined, verified: d.verified as Verified | undefined,
          other_open: d.other_open === true });
        for (const k of items ?? v.items) {
          const r = this.revs.get(k);
          if (!r || !this.isCurrentRev(r) || !this.isOpen(r)) continue;
          if (r.status === "queued") {
            this.move(r, "presented", e.at);
            if (r.body.kind === "notice") this.move(r, "closed", e.at);
          }
          r.presented_at = e.at;
        }
        break;
      }
      case "answer.recorded": {
        const rev = this.mustRev(d);
        this.recordAnswer(rev, d.answer as AnswerRecord, e);
        if (d.clear_default_notice === true) rev.default_notice_pending = false;
        break;
      }
      case "closeout.notices-delivered": {
        const items = (d.items as string[] | undefined) ?? [];
        const touched = new Set<string>();
        for (const k of items) {
          const r = this.revs.get(k);
          if (!r || !this.isCurrentRev(r) || r.body.kind !== "notice" || r.status !== "queued") continue;
          this.move(r, "presented", e.at);
          this.move(r, "closed", e.at);
          r.presented_at = e.at;
          touched.add(r.review_id);
        }
        for (const reviewId of touched) {
          const review = this.reviews.get(reviewId);
          if (!review) continue;
          const hasQueued = review.items.some((k) => this.revs.get(k)?.status === "queued");
          if (!hasQueued) {
            if (review.digest) review.digest.recorded = true;
            if (review.status === "open") {
              for (const [ownerKey, id] of this.openReviews) if (id === review.id) this.openReviews.delete(ownerKey);
            }
          }
        }
        break;
      }
      case "request.clarification-requested": {
        const r = this.mustRev(d);
        r.reply_seq = e.seq;
        r.reply_presentation = d.presentation_id as string | undefined;
        this.acknowledge(r, d.presentation_id, e.at);
        if ((d.chat_reply === true || d.clear_answer === true) && !(isSealedBallot(r.body) && r.answer)) {
          if (d.retain_answer !== true) delete r.answer;
          if (r.status === "granted") this.revoke(r);
          if (["granted", "answered", "hidden"].includes(r.status)) this.move(r, "presented", e.at);
        }
        if (r.status === "default_claimed") {
          this.revoke(r);
          this.move(r, "presented", e.at);
        }
        r.clarification = d.clarification as ClarificationRequest;
        break;
      }
      case "review.answered": {
        const review = this.reviews.get(d.review_id as string);
        if (review && typeof d.page_response_ms === "number") review.page_response_ms = d.page_response_ms;
        for (const answer of (d.answers as RecordedBrowserAnswer[] | undefined) ?? []) {
          this.recordAnswer(this.mustRev(answer), answer.answer, e);
        }
        for (const h of (d.hidden as { id: string; revision: number; until: string }[] | undefined) ?? []) {
          const r = this.mustRev(h);
          this.move(r, "hidden", e.at);
          r.hide_until = h.until;
        }
        for (const c of (d.clarifications as { id: string; revision: number; clarification: ClarificationRequest; presentation_id?: string }[] | undefined) ?? []) {
          const r = this.mustRev(c);
          r.reply_seq = e.seq;
          r.reply_presentation = c.presentation_id;
          this.acknowledge(r, c.presentation_id, e.at);
          if (r.status === "default_claimed") {
            this.revoke(r);
            this.move(r, "presented", e.at);
          }
          r.clarification = c.clarification;
        }
        break;
      }
      case "answer.withdrawn": {
        const r = this.mustRev(d);
        r.reply_seq = e.seq;
        r.reply_presentation = undefined;
        r.answer = undefined;
        const st = this.effective(r, e.at);
        if (st === "granted") this.revoke(r);
        if (st === "granted" || st === "answered") this.move(r, "presented", e.at);
        break;
      }
      case "request.hidden": {
        const r = this.mustRev(d);
        this.move(r, "hidden", e.at);
        r.hide_until = d.until as string;
        break;
      }
      case "request.stale":
      case "request.cancelled":
      case "request.expired": {
        const r = this.mustRev(d);
        if (e.type === "request.stale" && Array.isArray(d.changed)) r.stale_changed = d.changed as string[];
        this.revoke(r);
        this.move(r, e.type === "request.stale" ? "stale" : e.type === "request.cancelled" ? "cancelled" : "expired", e.at);
        break;
      }
      case "request.reversed":
        this.mustReq(d.id).reversals.push({ at: e.at, reason: d.reason as string, tags: d.tags as string[], revision: d.revision as number });
        break;
      case "request.taken_over": {
        const req = this.mustReq(d.id);
        req.owner = d.owner as Actor;
        req.epoch = d.epoch as number;
        if (typeof d.grant === "string") {
          const g = this.mustGrant(d.grant);
          g.status = "taken_over";
          this.move(this.revOf(g), g.from_default ? "presented" : "answered", e.at);
        }
        break;
      }
      case "grant.issued": {
        const g = { ...(d.grant as Grant) };
        this.grants.set(g.id, g);
        const r = this.revOf(g);
        r.grants.push(g.id);
        if (d.redo_basis) {
          r.expected_basis = d.redo_basis as Basis;
          r.default_resolution = "redo";
          delete r.remaining_scope;
          delete r.recovery_authorization;
        }
        this.move(r, g.from_default ? "default_claimed" : "granted", e.at);
        break;
      }
      case "grant.begun": {
        const g = this.mustGrant(d.grant);
        g.status = "used";
        g.used_at = e.at;
        this.move(this.revOf(g), "executing", e.at);
        break;
      }
      case "grant.applied": {
        const g = this.mustGrant(d.grant);
        const r = this.revOf(g);
        g.status = "done";
        const mismatch = d.mismatch as string[];
        if (mismatch.length) r.flags.push(`effect differs from authorization: ${mismatch.join(", ")}`);
        if (d.evidence && typeof d.evidence === "object") {
          const ev = d.evidence as { action?: string; target?: string; scope?: string; effect?: string };
          if (ev.action && ev.target && ev.scope && ev.effect) {
            r.applied_evidence = { action: ev.action, target: ev.target, scope: ev.scope, effect: ev.effect };
          }
        }
        this.move(r, mismatch.length ? "outcome_unknown" : "applied", e.at);
        this.recordDefaultApplication(r, g, d, e.at);
        break;
      }
      case "default.kept": {
        const r = this.mustRev(d);
        r.default_resolution = "keep";
        this.move(r, "applied", e.at);
        break;
      }
      case "grant.lease_expired": {
        const g = this.mustGrant(d.grant);
        const r = this.revOf(g);
        if (d.used === true) {
          r.flags.push("lease ran out before the effect was recorded");
          this.move(r, "outcome_unknown", e.at);
        } else {
          g.status = "expired";
          this.move(r, g.from_default ? "presented" : "answered", e.at);
        }
        break;
      }
      case "grant.released": {
        const g = this.mustGrant(d.grant);
        g.status = "released";
        this.move(this.revOf(g), g.from_default ? "presented" : "answered", e.at);
        break;
      }
      case "grant.reconciled": {
        const g = this.mustGrant(d.grant);
        const r = this.revOf(g);
        const outcome = d.outcome as Outcome;
        const target = this.reconcileTarget(r, outcome, d.unanticipated === true);
        g.status = outcome === "unknown" ? "used" : "done";
        if (outcome === "different") r.flags.push("reconciled as different from what was authorized");
        if (outcome === "partial") {
          const recovery = d.recovery_basis as Basis;
          if (Object.keys(recovery).length) r.expected_basis = { ...recovery };
          r.remaining_scope = d.remaining_scope as string;
          r.recovery_authorization = (d.recovery_authorization as Authorization | undefined) ?? this.authorizationAtGrant(r, g);
        }
        r.reconciliations.push({ at: e.at, outcome, grant: g.id });
        if (target !== r.status) this.move(r, target, e.at);
        this.recordDefaultApplication(r, g, d, e.at);
        break;
      }
      default:
        throw new CorruptStoreError(`event ${e.seq} has an unknown type: ${e.type}`);
    }
  }

  // ---- helpers ------------------------------------------------------------

  private commit(op: string, type: string, actor: Actor, data: Args, result: OpResult, opId?: string,
    payloads?: Record<string, unknown>): OpResult {
    const event = this.store.append(
      { type, at: this.now().toISOString(), ...(opId ? { op_id: opId } : {}), actor, data: { op, ...data }, result },
      payloads,
    );
    this.apply(event);
    this.events.emit("commit", event);
    return result;
  }

  private recordAnswer(rev: Rev, answer: AnswerRecord, event: StoredEvent): void {
    const at = event.at;
    rev.reply_seq = event.seq;
    rev.reply_presentation = answer.presentation_id;
    this.acknowledge(rev, answer.presentation_id, at);
    rev.answer = answer;
    delete rev.clarification;
    rev.answer_count += 1;
    const state = this.effective(rev, at);
    if (state === "granted" || state === "default_claimed") this.revoke(rev);
    if (["granted", "default_claimed", "presented", "hidden", "answered"].includes(state)) this.move(rev, "answered", at);
    this.checkLateConflict(rev, at);
  }

  private acknowledge(rev: Rev, presentation: unknown, at: string): void {
    const receipt = this.reviews.get(rev.review_id)?.presentations.find(p => p.id === presentation);
    if (receipt) receipt.acknowledged_at ??= at;
  }

  /** Records lease and expiry deadlines that passed since the last operation. */
  private sweep(): void {
    const now = this.now().getTime();
    for (const g of this.grants.values()) {
      if (Date.parse(g.lease_until) > now) continue;
      const rev = this.revOf(g);
      if (g.status === "active" || (g.status === "used" && rev.status === "executing")) {
        this.commit("sweep", "grant.lease_expired", SYSTEM, { grant: g.id, used: g.status === "used" }, { code: EXIT.OK });
      }
    }
    for (const r of this.revs.values()) {
      const exp = r.body.expires_at;
      if (exp && Date.parse(exp) <= now && this.isCurrentRev(r) && this.effective(r, new Date(now).toISOString()) === "presented") {
        this.commit("sweep", "request.expired", SYSTEM, { id: r.id, revision: r.revision }, { code: EXIT.OK });
      }
    }
  }

  private addRequest(e: StoredEvent, id: string, sha: string | undefined, revision = 1): void {
    this.reqs.set(id, { id, current: revision, owner: e.data.owner as Actor, epoch: 1, observers: [], reversals: [] });
    this.addRev(e, id, revision, sha);
  }

  private addRev(e: StoredEvent, id: string, revision: number, sha = e.payloads?.body): void {
    if (!sha) throw new CorruptStoreError(`event ${e.seq} has no request body`);
    const basis = { ...(e.data.basis as Basis) };
    const review_id = e.data.review_id as string;
    const r: Rev = {
      key: key(id, revision), id, revision, body: this.store.getPayload<RequestBody>(sha), body_sha: sha,
      status: "queued", basis, expected_basis: { ...basis }, review_id, asked_at: e.at,
      answer_count: 0, grants: [], flags: [], reconciliations: [],
      ...(e.data.blind_swapped === true ? { blind_swapped: true } : {}),
      ...(e.data.policy ? { policy: e.data.policy as PolicyRecord } : {}),
    };
    this.revs.set(r.key, r);
    let v = this.reviews.get(review_id);
    const rawOwner = (e.data.owner as Actor | undefined) ?? e.actor;
    const owner: Actor | undefined = rawOwner?.machine && rawOwner.session
      ? { machine: rawOwner.machine, session: rawOwner.session } : undefined;
    if (!v) {
      v = { id: review_id, status: "open", items: [], presentations: [], ...(owner ? { owner } : {}) };
      this.reviews.set(review_id, v);
    }
    if (v.status === "open" && owner) this.openReviews.set(actorKey(owner), review_id);
    v.items.push(r.key);
  }

  private move(r: Rev, to: State, at: string): void {
    assertTransition(this.effective(r, at), to);
    r.status = to;
    if (to !== "hidden") delete r.hide_until;
  }

  private revoke(r: Rev): void {
    for (const id of r.grants) {
      const g = this.grants.get(id);
      if (g?.status === "active") g.status = "revoked";
    }
  }

  private effective(r: Rev, at: string): State {
    if (r.status === "hidden" && r.hide_until && Date.parse(r.hide_until) <= Date.parse(at)) return "presented";
    return r.status;
  }

  private reconcileTarget(r: Rev, outcome: Outcome, unanticipated: boolean): State {
    switch (outcome) {
      case "completed":
      case "different":
        return "applied";
      case "unknown":
        return "outcome_unknown";
      case "not-performed":
        return r.answer ? "answered" : "presented";
      case "partial":
        return unanticipated ? "stale" : r.answer ? "answered" : "presented";
    }
  }

  private authorizationAtGrant(rev: Rev, grant: Grant): Authorization {
    if (grant.base_authorization) return grant.base_authorization;
    // Older partial-recovery grants stored only the remaining scope.
    if (rev.remaining_scope && !rev.answer?.authorization) return rev.body.options?.find(o => o.id === grant.option)?.authorization ?? grant.authorization;
    return grant.authorization;
  }

  private appliedDefaultBasis(rev: Rev, supplied: unknown): Basis {
    const basis = basisArg(supplied) ?? {};
    if (Object.keys(rev.basis).some((path) => !(path in basis))) {
      throw new UsageError("record the basis fingerprints for the state the default left");
    }
    return basis;
  }

  private recordDefaultApplication(rev: Rev, grant: Grant, data: Args, at: string): void {
    if (!data.applied_default_basis) return;
    rev.default_application = { grant: grant.id, basis: data.applied_default_basis as Basis };
    rev.default_notice_pending = true;
    rev.flags.push("applied by default: change?");
    this.checkLateConflict(rev, at);
  }

  private checkLateConflict(rev: Rev, at: string): void {
    if (!rev.default_application || rev.default_resolution) return;
    const grant = this.mustGrant(rev.default_application.grant);
    if (rev.status === "applied" && contradictsDefault(rev.answer, grant)) {
      rev.flags.push("late answer conflicts with the applied default");
      rev.default_notice_pending = true;
      this.move(rev, "late_conflict", at);
    } else if (rev.status === "late_conflict" && rev.answer?.value === grant.option && !contradictsDefault(rev.answer, grant)) {
      this.move(rev, "applied", at);
    }
  }

  private recoveryNeedsNewScope(rev: Rev, current: Authorization): boolean {
    return rev.recovery_authorization !== undefined && !sameAuthorization(rev.recovery_authorization, current);
  }

  private closedResult(st: State): OpResult | undefined {
    switch (st) {
      case "cancelled": return { code: EXIT.CANCELLED, message: "the agent withdrew this request" };
      case "expired": return { code: EXIT.EXPIRED, message: "this request expired without an answer" };
      case "superseded": return { code: EXIT.REVOKED, message: "this revision was replaced by a newer one" };
      case "stale": return { code: EXIT.STALE, message: "a precondition changed; re-ask with utp revise" };
      case "closed": return { code: EXIT.NOT_ALLOWED, message: "notices need no answer" };
      default: return undefined;
    }
  }

  private grantRefusal(g: Grant, rev: Rev, req: Req, actor: Actor): OpResult | undefined {
    const at = { grant: g.id };
    if (g.status === "taken_over" || g.epoch !== req.epoch) {
      return { code: EXIT.EPOCH, ...at, message: "another session took this request over; this grant's lease epoch is outdated" };
    }
    if (!sameActor(g.owner, actor)) return { code: EXIT.NOT_ALLOWED, ...at, message: "this grant belongs to another session" };
    if (rev.status === "stale") return { code: EXIT.STALE, ...at, message: "a precondition changed; don't act. Re-ask with utp revise" };
    if (rev.status === "cancelled") return { code: EXIT.CANCELLED, ...at, message: "the request was cancelled" };
    if (g.status === "revoked" || g.status === "released") {
      return { code: EXIT.REVOKED, ...at, message: "the answer behind this grant was revised or withdrawn, or the request was replaced" };
    }
    if (g.status === "expired") return { code: EXIT.EXPIRED, ...at, message: "the grant's lease ran out before it was used; run utp wait again" };
    return undefined;
  }

  private grantContext(a: Args): { g: Grant; rev: Rev; req: Req } | OpResult {
    const g = this.grants.get(str(a, "grant"));
    if (!g) return notFound(a.grant);
    const rev = this.revOf(g);
    return { g, rev, req: this.reqOf(rev) };
  }

  private answerRecord(rev: Rev, a: Args, actor: Actor, at: string, browser = false): AnswerRecord {
    const options = rev.body.kind === "judge" ? BALLOT_OPTIONS : rev.body.options ?? [];
    const value = optStr(a, "value") ?? null;
    if (value !== null && !options.some((o) => o.id === value)) {
      throw new UsageError(`option ${value} isn't on this card; its options are ${options.map((o) => o.id).join(", ") || "none"}`);
    }
    const disposition = optStr(a, "disposition") as Disposition | undefined;
    if (disposition !== undefined && disposition !== "answered_elsewhere" && disposition !== "no_longer_matters") {
      throw new UsageError("disposition must be answered_elsewhere or no_longer_matters");
    }
    const custom = optStr(a, "custom");
    const items = this.answerMap(a.items, "items");
    const details = this.answerMap(a.details, "details");
    const suppliedNote = optStr(a, "note");
    const note = isSealedBallot(rev.body) ? suppliedNote?.trim() || undefined : suppliedNote;
    if (rev.body.sealed_ballot) {
      if (!browser && a.channel !== "terminal-review") throw new UsageError("Use the review page or terminal reviewer for a sealed ballot.");
      if (value === null || custom || disposition || items || details) throw new UsageError("Choose a listed ballot option.");
      if ([...(note ?? "")].length > rev.body.sealed_ballot.note_limit) throw new UsageError("The note exceeds this ballot's limit.");
    }
    let ratings: AnswerRecord["ratings"];
    let repeat_test: boolean | undefined;
    if (rev.body.sealed_ballot?.repeat_test && a.repeat_test !== undefined) {
      if (typeof a.repeat_test !== "boolean") throw new UsageError("repeat_test must be true or false");
      repeat_test = a.repeat_test;
    }
    if (rev.body.kind === "judge") {
      if (value === null || custom || disposition || items || details) {
        throw new UsageError("choose a listed ballot option");
      }
      if (a.ratings !== undefined) {
        const r = a.ratings as { a?: unknown; b?: unknown } | null;
        if (!r || ![r.a, r.b].every((score) => typeof score === "number" && Number.isInteger(score) && score >= 1 && score <= 5)) {
          throw new UsageError("give both candidates a rating from 1 to 5");
        }
        ratings = { a: r.a as number, b: r.b as number };
      }
      if (a.repeat_test !== undefined) {
        if (typeof a.repeat_test !== "boolean") throw new UsageError("repeat_test must be true or false");
        repeat_test = a.repeat_test;
      }
    }
    const prompts = itemPrompts(rev.body);
    if (prompts.length) {
      if (value !== null || ((custom || disposition) && (items || details))) {
        throw new UsageError("use item answers, a custom answer, or a disposition for this card");
      }
      if (!custom && !disposition) {
        const problem = itemAnswerProblem(prompts, items, details);
        if (problem) throw new UsageError(problem);
      }
    }
    if (value === null && !custom && !disposition && !items) {
      throw new UsageError("an answer needs an option, your own words, item answers, or a disposition");
    }
    const sureness = optStr(a, "sureness");
    if (sureness !== undefined && !SURENESS.some((choice) => choice === sureness)) {
      throw new UsageError("sureness must be sure, leaning or unsure");
    }
    const feedback = optStr(a, "feedback");
    if (browser && feedback !== undefined && !Object.hasOwn(CLARITY_FEEDBACK, feedback)) {
      throw new UsageError("choose one of the available clarity ratings");
    }
    const channel = str(a, "channel");
    const record: AnswerRecord = {
      value, channel, verified: browser ? "channel" : PERSON_CHANNELS[channel] ?? "none", machine: actor.machine, session: actor.session, at,
    };
    const extra: Partial<AnswerRecord> = {
      custom, items, details, disposition, sureness: sureness as AnswerRecord["sureness"],
      feedback, note, ratings, repeat_test, quote: optStr(a, "quote"),
      addressed: a.addressed === true ? true : undefined,
    };
    if (channel === "terminal-review" && typeof a.active_response_ms === "number"
      && Number.isSafeInteger(a.active_response_ms) && a.active_response_ms >= 0) {
      extra.active_response_ms = a.active_response_ms;
    }
    for (const [k, v] of Object.entries(extra)) if (v !== undefined) (record as unknown as Args)[k] = v;
    return record;
  }

  private answerMap(value: unknown, name: string): Record<string, string> | undefined {
    if (value === undefined) return undefined;
    if (!value || typeof value !== "object" || Array.isArray(value)
        || !Object.values(value).every((entry) => typeof entry === "string")) {
      throw new UsageError(`${name} must map item ids to text`);
    }
    return value as Record<string, string>;
  }

  private evidenceArg(v: unknown): { action: string; target: string; scope: string; effect: string } & Args {
    const ev = this.objArg(v, "evidence");
    for (const f of ["action", "target", "scope", "effect"]) {
      if (typeof ev[f] !== "string" || (ev[f] as string).trim() === "") {
        throw new UsageError(`evidence needs ${f}: restate the action, target and scope you carried out, and describe the effect`);
      }
    }
    return ev as { action: string; target: string; scope: string; effect: string } & Args;
  }

  private objArg(v: unknown, name: string): Args {
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new UsageError(`${name} must be a JSON object`);
    return v as Args;
  }

  private basisFor(body: RequestBody, supplied: Basis | undefined): Basis {
    const out: Basis = {};
    for (const p of body.basis?.files ?? []) {
      const sha = supplied?.[p];
      if (!sha) throw new UsageError(`no fingerprint for basis file ${p}; the utp client computes these`);
      out[p] = sha;
    }
    return out;
  }

  private changedBasis(r: Rev, supplied: Basis | undefined, expected = r.expected_basis): string[] {
    const paths = Object.keys(expected);
    if (paths.length === 0) return [];
    if (!supplied) throw new UsageError("this request has basis files; pass their current fingerprints (the utp client does this)");
    return paths.filter((p) => supplied[p] !== expected[p]);
  }

  private authorizationFor(r: Rev, a: AnswerRecord): Authorization | undefined {
    if (a.disposition || a.value === null) return undefined;
    return a.authorization ?? r.body.options?.find((o) => o.id === a.value)?.authorization;
  }

  private replaced(rev: Rev, req: Req): OpResult {
    return {
      code: EXIT.REVOKED, current: key(req.id, req.current),
      message: `revision ${rev.revision} was replaced by revision ${req.current}; answers and grants never carry over to a newer revision`,
    };
  }

  private view(r: Rev): Args {
    const req = this.reqOf(r);
    const prev = r.revision > 1 ? this.revs.get(key(r.id, r.revision - 1)) : undefined;
    const body = this.visibleBody(r);
    return {
      id: r.id, revision: r.revision, current: r.revision === req.current, status: this.effective(r, this.now().toISOString()),
      body, basis_files: r.body.kind === "judge" ? [] : Object.keys(r.basis), answer: r.answer ?? null, answers: r.answer_count,
      ...(r.body.kind === "judge" && r.body.blind && r.answer ? { blind_reveal: revealJudgment(r.body.blind, r.blind_swapped === true) } : {}),
      grants: r.grants.map((g) => this.grants.get(g)), flags: r.flags, review_id: r.review_id, asked_at: r.asked_at,
      presented_at: r.presented_at ?? null, hide_until: r.hide_until ?? null, remaining_scope: r.remaining_scope ?? null,
      reconciliations: r.reconciliations, reversals: this.reversalsOf(req), owner: req.owner, observers: req.observers.length,
      ...(this.revisitsOf(r.id).length ? { revisits: this.revisitsOf(r.id) } : {}),
      ...(r.body.kind === "revisit" && r.body.revisit ? { earlier_decision: this.earlierDecision(r.body.revisit.decision) } : {}),
      ...(r.policy ? { policy: r.policy } : {}),
      ...(r.clarification ? { clarification: r.clarification } : {}),
      ...(r.applied_evidence ? { applied_evidence: r.applied_evidence } : {}),
      ...(prev ? { revision_diff: computeRevisionDiff({ ...prev, body: this.visibleBody(prev) }, { ...r, body }) } : {}),
      epoch: req.epoch,
    };
  }

  private visibleBody(rev: Rev): RequestBody {
    return rev.body.kind === "judge" ? publicJudgment(rev.body, rev.blind_swapped === true) : rev.body;
  }

  private resolve(ref: string): Rev | undefined {
    const [id, revText] = ref.split("@");
    const req = this.reqs.get(id ?? "");
    if (!req) return undefined;
    return this.revs.get(key(req.id, revText === undefined ? req.current : Number(revText)));
  }

  private current(req: Req): Rev {
    const r = this.revs.get(key(req.id, req.current));
    if (!r) throw new CorruptStoreError(`request ${req.id} has no revision ${req.current}`);
    return r;
  }

  private lastGrant(r: Rev): Grant | undefined {
    const id = r.grants.at(-1);
    return id ? this.grants.get(id) : undefined;
  }

  private isCurrentRev(r: Rev): boolean {
    return this.reqs.get(r.id)?.current === r.revision;
  }

  private wasReversed(r: Rev): boolean {
    return this.reversalsOf(this.reqOf(r)).some((entry) => entry.revision === r.revision);
  }

  private wasAmended(r: Rev): boolean {
    return this.revisitsOf(r.id).some((v) => v.outcome === "amend" && v.revision === r.revision);
  }

  /** Why this revision's answer can no longer be acted on, if a reversal or an amendment retired it. */
  private retiredBy(r: Rev): "reversed" | "amended" | undefined {
    return this.wasReversed(r) ? "reversed" : this.wasAmended(r) ? "amended" : undefined;
  }

  /** A decision the log holds: answered, applied, or a delivered level-1 decision recorded with utp decide. */
  private isLogged(r: Rev): boolean {
    return !!r.answer || r.status === "applied"
      || (r.status === "closed" && r.body.kind === "notice" && r.body.level === 1 && !!r.policy);
  }

  /** Answered revisit cards, by the id of the decision each one reconsidered, oldest first. */
  private revisitsOf(id: string): RevisitRecord[] {
    if (!this.revisitCache) {
      const recorded = new Set<State>(["answered", "granted", "executing", "applied", "outcome_unknown"]);
      const index = new Map<string, RevisitRecord[]>();
      for (const req of this.reqs.values()) {
        const rev = this.current(req);
        const spec = rev.body.revisit;
        const outcome = rev.answer?.value;
        if (rev.body.kind !== "revisit" || !spec || !rev.answer || !isRevisitOutcome(outcome) || !recorded.has(rev.status)) continue;
        const [target = "", revision] = spec.decision.split("@");
        const amendment = outcome === "amend" ? rev.body.options?.find((o) => o.id === "amend")?.label : undefined;
        const list = index.get(target) ?? [];
        list.push({ request: rev.key, revision: Number(revision), outcome, change: spec.change,
          ...(amendment ? { amendment } : {}), at: rev.answer.at, tags: rev.body.tags ?? [] });
        index.set(target, list);
      }
      for (const list of index.values()) list.sort((a, b) => a.at.localeCompare(b.at));
      this.revisitCache = index;
    }
    return this.revisitCache.get(id) ?? [];
  }

  /** Reversals recorded with utp reverse, plus decisions the person reversed through a revisit. */
  private reversalsOf(req: Req): Req["reversals"] {
    const revisited = this.revisitsOf(req.id).filter((v) => v.outcome === "reverse")
      .map((v) => ({ at: v.at, reason: `${v.change} (revisit ${v.request})`, tags: v.tags, revision: v.revision }));
    return revisited.length ? [...req.reversals, ...revisited] : req.reversals;
  }

  private earlierDecision(ref: string): EarlierDecision | undefined {
    const target = this.resolve(ref);
    if (!target) return undefined;
    const answer = this.savedAnswer(target);
    return { ref: target.key, question: this.visibleBody(target).question, ...(answer ? { answer } : {}),
      decided_at: target.answer?.at ?? target.asked_at, status: this.effective(target, this.now().toISOString()) };
  }

  /** Pins a revisit card to the logged decision it reconsiders, or says why it can't be asked. */
  private revisitBody(body: RequestBody): RequestBody | OpResult {
    if (body.kind !== "revisit" || !body.revisit) return body;
    const target = this.resolve(body.revisit.decision);
    if (!target) return notFound(body.revisit.decision);
    if (target.body.kind === "revisit") {
      return { code: EXIT.NOT_ALLOWED, message: "revisit the original decision, not an earlier revisit of it" };
    }
    if (!this.isLogged(target)) {
      return { code: EXIT.NOT_ALLOWED, message: "a revisit needs an answered or applied decision, or a delivered level-1 decision recorded with utp decide" };
    }
    return pinRevisitTarget(body, target.id, target.revision);
  }

  private isOpen(r: Rev): boolean {
    return !TERMINAL.has(r.status) && r.status !== "applied";
  }

  private reqOf(r: Rev): Req {
    return this.mustReq(r.id);
  }

  private revOf(g: Grant): Rev {
    const r = this.revs.get(key(g.request_id, g.revision));
    if (!r) throw new CorruptStoreError(`grant ${g.id} names a missing revision`);
    return r;
  }

  private mustReq(id: unknown): Req {
    const req = this.reqs.get(id as string);
    if (!req) throw new CorruptStoreError(`unknown request ${String(id)}`);
    return req;
  }

  private mustRev(d: Args): Rev {
    const r = this.revs.get(key(d.id as string, d.revision as number));
    if (!r) throw new CorruptStoreError(`unknown revision ${String(d.id)}@${String(d.revision)}`);
    return r;
  }

  private mustGrant(id: unknown): Grant {
    const g = this.grants.get(id as string);
    if (!g) throw new CorruptStoreError(`unknown grant ${String(id)}`);
    return g;
  }
}
