// Queuing and revising use the same checks as the standalone command.

import { createHash } from "node:crypto";
import { exposesBlindIdentity, normalizeBlind } from "./blind.js";
import { validArtifact } from "./review-artifact.js";
import {
  DURABLE_INTENTS, KINDS, REQUEST_INTENTS, REVISIT_OUTCOMES, RUNTIME_INTENTS,
  type DurableIntent, type RequestBody, type ReviewIntent, type RuntimeIntent, type SuggestedLane,
} from "./types.js";
import { hasDatedEvidence, QUALITY_RULES, qualityWarnings, type SharedContext } from "./quality.js";

export interface CheckFailure {
  rule: string;
  message: string;
  waivable: boolean;
  suggested_lane?: SuggestedLane;
}

export interface LaneAdvice {
  rule: string;
  message: string;
  suggested_lane: SuggestedLane;
}

const DURABLE_INTENT_SET = new Set<string>(DURABLE_INTENTS);
const RUNTIME_INTENT_SET = new Set<string>(RUNTIME_INTENTS);
const S35_KINDS = new Set<string>(["notice", "clarify", "choose"]);

const S34_HARD_PATTERNS: readonly RegExp[] = [
  /\b(?:allow|approve|permit|grant(?:\s+permission\s+to)?)\s+(?:this\s+|the\s+|a\s+)?(?:shell\s+command|command\s+execution|tool\s+call|tool\s+invocation|tool\s+execution|local\s+command|bash\s+command|powershell\s+command|terminal\s+command)\b/i,
  /\b(?:run(?:ning)?|execut(?:e|ing))\s+(?:this|the|a\s+single)\s+(?:shell|bash|powershell|terminal|local)\s+command\b/i,
  /\b(?:approve|allow|grant|confirm)\b[^.?!]{0,80}\b(?:tool|command|runtime)\s+permission\b/i,
  /\b(?:tool|command|runtime)\s+permission\s+(?:prompt|request)\b/i,
  /\b(?:sandbox|command-network)\s+(?:escalation|bypass|permission|override)\b/i,
  /\bnetwork\s+(?:escalation|bypass|override)\b/i,
  /\b(?:escalate|bypass)\s+(?:the\s+)?(?:sandbox|command\s+sandbox|network\s+policy|tool\s+policy)\b/i,
  /\b(?:approve|allow|grant|confirm)\s+(?:the\s+)?(?:local\s+)?hook\s+trust\b/i,
  /\b(?:may\s+i|can\s+i|allow\s+me\s+to|approve(?:\s+using)?|permit(?:\s+using)?)\s+(?:use|launch|spawn|invoke|message|delegate\s+to)\s+(?:another|a\s+second|an\s+additional)\s+(?:agent|launcher|subagent)\b/i,
  /\b(?:launcher|subagent|local\s+agent)\s+(?:delegation|permission|approval|launch)\b/i,
  /\bdelegate\s+(?:this\s+(?:task|step|work)\s+)?to\s+(?:a|another|the|a\s+second)\s+(?:local\s+)?(?:launcher|agent|subagent)\b/i,
  /\b(?:may\s+i|can\s+i|allow\s+me\s+to)\s+use\s+[^.?!]{1,40}\s+as\s+the\s+launcher\b/i,
  /\bmessage\s+(?:that|this|an)\s+additional\s+agent\b/i,
];

const S34_ACTION_HARD_PATTERNS: readonly RegExp[] = [
  /^(?:run|execute|allow|approve)\s+(?:a\s+|this\s+|the\s+)?(?:shell|bash|powershell|terminal|local)\s+command$/i,
  /^(?:allow|approve|run|invoke)\s+(?:a\s+|this\s+|the\s+)?tool(?:\s+call|\s+invocation)?$/i,
  /^(?:sandbox|network|command-network)\s+(?:escalation|bypass|override)$/i,
  /^(?:launcher|subagent|local\s+agent)\s+(?:delegation|launch)$/i,
  /^delegate\s+to\s+(?:launcher|agent|subagent|worker)$/i,
];

const S34_ADVICE_PATTERN = /\b(?:run(?:ning)?|execut(?:e|ing))\s+(?:this|the|a)\s+(?:command|script)\b/i;

const S35_HARD_PATTERNS: readonly RegExp[] = [
  /^(?:status(?:\s+update)?[:\s-]+)?(?:turn\s+(?:finished|complete[d]?|ended|done)|reply\s+finished|session\s+(?:heartbeat|stalled|idle|active|alive|status\s+update)(?:\s+(?:heartbeat|update|ping|check))?|(?:progress|status)\s+(?:heartbeat|update|tick)|heartbeat(?:\s+(?:check|update|ping))?|in\s+progress|still\s+(?:working|running)|working\s+on\s+it)(?:\s*[:\-–—.]\s*(?:heartbeat|update|ping|no\s+(?:change|progress|output)|still\s+(?:waiting|running|working)|idle|active|alive|stalled)?)?[.!\s]*$/i,
  /\b(?:turn\s+(?:finished|complete[d]?|ended|done)|reply\s+finished|session\s+stalled\s+heartbeat|status\s+heartbeat|progress\s+heartbeat)\b/i,
];

const S35_SUBSTANTIVE_CHANGE_CUE = /\b(?:raised|lowered|switched|changed|updated|fixed|added|removed|deployed|configured|migrated|enabled|disabled|renamed|replaced|set|moved|tuned|adjusted|timeout|interval|threshold)\b/i;

const S35_CHOICE_CUE = /\?|\b(?:should|which|choose|decide|retry|abort|cancel|resume|switch|proceed|stop|continue|keep|drop|option|approach|wait)\b/i;
const S35_ACK_ONLY_OPTION = /^(?:ok|okay|ack|acknowledge|acknowledged|noted|got\s+it|dismiss|close)$/i;

const S34_MESSAGE =
  "This looks like a native runtime permission (tool call, shell command, sandbox escalation, or launcher delegation). "
  + "Use your agent runtime's native permission prompt instead (suggested_lane: native_permission). "
  + `If this is genuinely a durable operator approval, set request_intent to one of: ${DURABLE_INTENTS.join(", ")}.`;

const S35_MESSAGE =
  "Pure session status, turn-finished, heartbeat, or stall updates belong in session status or chat rather than a UTP card (suggested_lane: session_chat). "
  + "Open a UTP card only when a person needs to make a decision, review a consequential change, or act on an unresolved choice.";

function frozenLaneTexts(b: Partial<RequestBody>): { question: string; labels: string[]; actions: string[] } {
  const question = typeof b.question === "string" ? b.question.trim() : "";
  const options = Array.isArray(b.options) ? b.options : [];
  const labels: string[] = [];
  const actions: string[] = [];
  for (const opt of options) {
    if (opt && typeof opt === "object") {
      if (typeof opt.label === "string" && opt.label.trim()) labels.push(opt.label.trim());
      if (opt.authorization && typeof opt.authorization === "object" && typeof opt.authorization.action === "string" && opt.authorization.action.trim()) {
        actions.push(opt.authorization.action.trim());
      }
    }
  }
  return { question, labels, actions };
}

function matchesS34Phrase(b: Partial<RequestBody>): boolean {
  const { question, labels, actions } = frozenLaneTexts(b);
  const prose = b.kind === "handoff" ? [...labels] : [question, ...labels];
  if (prose.some((text) => text && S34_HARD_PATTERNS.some((re) => re.test(text)))) return true;
  if (actions.some((action) => S34_HARD_PATTERNS.some((re) => re.test(action)) || S34_ACTION_HARD_PATTERNS.some((re) => re.test(action)))) {
    return true;
  }
  return false;
}

function matchesS35Status(b: Partial<RequestBody>): boolean {
  if (!S35_KINDS.has(b.kind as string)) return false;
  const { question, labels } = frozenLaneTexts(b);
  if (!question) return false;
  const questionHit = S35_HARD_PATTERNS.some((re) => re.test(question));
  const labelHit = labels.some((label) => S35_HARD_PATTERNS.some((re) => re.test(label)));
  if (!questionHit && !labelHit) return false;
  if (b.kind === "notice") {
    // Notices about configuring heartbeat/idle/timeout behavior are legitimate informational notices.
    if (S35_SUBSTANTIVE_CHANGE_CUE.test(question) && !S35_HARD_PATTERNS[0]!.test(question)) return false;
    return true;
  }
  // Stalled project or status context asking a real decision with substantive choices stays allowed.
  const hasRealChoice = S35_CHOICE_CUE.test(question) && labels.some((label) => !S35_ACK_ONLY_OPTION.test(label));
  return !hasRealChoice;
}

/** Lane-boundary intake rules shared by checkRequest and Engine.flush (for legacy queued cards). */
export function checkLaneRules(body: unknown): CheckFailure[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  const b = body as Partial<RequestBody>;
  const out: CheckFailure[] = [];
  if (b.request_intent !== undefined) {
    if (typeof b.request_intent !== "string" || !REQUEST_INTENTS.includes(b.request_intent as never)) {
      out.push({
        rule: "S26-fields",
        waivable: false,
        message: `request_intent must be one of: ${REQUEST_INTENTS.join(", ")}.`,
      });
    } else if (RUNTIME_INTENT_SET.has(b.request_intent)) {
      out.push({
        rule: "S34-native-permission",
        waivable: false,
        suggested_lane: "native_permission",
        message: S34_MESSAGE,
      });
    }
  }
  const hasDurableIntent = typeof b.request_intent === "string" && DURABLE_INTENT_SET.has(b.request_intent);
  if (!out.some((f) => f.rule === "S34-native-permission") && !hasDurableIntent && matchesS34Phrase(b)) {
    out.push({
      rule: "S34-native-permission",
      waivable: false,
      suggested_lane: "native_permission",
      message: S34_MESSAGE,
    });
  }
  if (matchesS35Status(b)) {
    out.push({
      rule: "S35-session-status",
      waivable: false,
      suggested_lane: "session_chat",
      message: S35_MESSAGE,
    });
  }
  return out;
}

/** Non-blocking lane guidance for ambiguous wording or durable-intent phrase downgrades. */
export function laneAdvice(body: unknown): LaneAdvice[] {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return [];
  const b = body as Partial<RequestBody>;
  const advice: LaneAdvice[] = [];
  const hasDurableIntent = typeof b.request_intent === "string" && DURABLE_INTENT_SET.has(b.request_intent);
  if (hasDurableIntent && matchesS34Phrase(b)) {
    advice.push({
      rule: "S34-native-permission",
      suggested_lane: "native_permission",
      message: `Card wording resembles a runtime permission, downgraded to advice because request_intent is "${b.request_intent as DurableIntent}". Confirm this really requires a durable operator decision rather than a native permission prompt.`,
    });
  } else if (!hasDurableIntent && !matchesS34Phrase(b) && b.kind !== "handoff") {
    const { question, actions } = frozenLaneTexts(b);
    if ((question && S34_ADVICE_PATTERN.test(question)) || actions.some((a) => S34_ADVICE_PATTERN.test(a))) {
      advice.push({
        rule: "A34-lane-advice",
        suggested_lane: "native_permission",
        message: "Wording mentions running a command or script; if this is only a local runtime permission, use your native permission prompt instead of UTP.",
      });
    }
  }
  if (S35_KINDS.has(b.kind as string) && b.kind !== "notice" && !matchesS35Status(b)) {
    const { question } = frozenLaneTexts(b);
    if (question && S35_HARD_PATTERNS.some((re) => re.test(question))) {
      advice.push({
        rule: "A35-lane-advice",
        suggested_lane: "session_chat",
        message: "Card mentions session status alongside a choice; keep pure status updates in session chat and use UTP only for the operator decision.",
      });
    }
  }
  return advice;
}

export function checkDocumentAdvice(input: Record<string, unknown>): LaneAdvice[] {
  if (!Object.hasOwn(input, "review") || Object.hasOwn(input, "kind")) return laneAdvice(input);
  const review = input.review as { requests?: unknown[] } | null;
  if (!Array.isArray(review?.requests)) return [];
  return review.requests.flatMap((card, index) =>
    laneAdvice(card).map((item) => ({ ...item, message: `Request ${index + 1}. ${item.message}` })),
  );
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const itemId = /^[A-Za-z0-9_-]+$/;

function checkedItems(raw: unknown, field: string, rule: string, textFields: string[],
  fail: (rule: string, message: string) => void): Record<string, unknown>[] {
  if (!Array.isArray(raw) || !raw.length) {
    fail(rule, `add at least one item to ${field}`);
    return [];
  }
  const ids = new Set<string>();
  const items = [];
  for (const [index, entry] of raw.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      fail(rule, `${field} item ${index + 1} must be an object`);
      continue;
    }
    const item = entry as Record<string, unknown>;
    if (!nonEmpty(item.id) || !itemId.test(item.id) || ids.has(item.id)) {
      fail(rule, `${field} item ${index + 1} needs a unique id with letters, digits, - or _`);
    } else ids.add(item.id);
    const missing = textFields.filter((key) => !nonEmpty(item[key]));
    if (missing.length) fail(rule, `${field} item ${index + 1} needs ${missing.join(", ")}`);
    items.push(item);
  }
  return items;
}

export function checkGoals(raw: unknown, rule = "completion-goals"): CheckFailure[] {
  const failures: CheckFailure[] = [];
  const fail = (id: string, message: string) => failures.push({ rule: id, message, waivable: false });
  for (const goal of checkedItems(raw, "goals", rule, ["goal"], fail)) {
    if (!["covered", "partly_covered", "not_covered"].includes(goal.coverage as string)) {
      fail(rule, "each goal needs an explicit coverage result");
    }
    if (!Array.isArray(goal.evidence) || !goal.evidence.length
        || !goal.evidence.every((item) => hasDatedEvidence(item) && nonEmpty(item.kind))) {
      fail(rule, "each goal needs dated evidence with a claim, kind and source");
    }
  }
  return failures;
}

export function checkRequest(body: unknown, shared?: SharedContext): CheckFailure[] {
  const out: CheckFailure[] = [];
  const fail = (rule: string, message: string) => out.push({ rule, message, waivable: false });
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    fail("S00-shape", "the request must be a JSON object");
    return out;
  }
  const b = body as Partial<RequestBody>;
  if (b.artifact !== undefined && (!validArtifact(b.artifact) || b.kind === "judge" || b.sealed_ballot)) {
    fail("S33-review-artifact", "An optional review artifact needs a format, title, attached HTML source, source revision and UTC generation time. Blind ballots use their anonymous candidates.");
  }
  if (!KINDS.includes(b.kind as never)) fail("S01-kind", `kind must be one of: ${KINDS.join(", ")}`);
  if (b.kind === "judge") {
    const blind = normalizeBlind(b.blind);
    if (typeof blind === "string") fail("S31-blind-candidates", blind);
    else if (exposesBlindIdentity(b, blind)) fail("S31-blind-candidates", "remove candidate identities from the displayed text");
    if (b.options !== undefined || b.recommendation !== undefined || b.previews !== undefined
        || b.default !== undefined || b.skip_if !== undefined || b.level !== 3) {
      fail("S31-blind-candidates", "use level 3 and put the candidates and recommendation in blind");
    }
  } else if (b.blind !== undefined) {
    fail("S31-blind-candidates", "use a judge request for blind candidates");
  }
  if (!nonEmpty(b.question)) fail("S02-question", "question is required");
  if (b.summary !== undefined && !nonEmpty(b.summary)) {
    fail("S21-summary", "summary must explain in plain language what this question addresses");
  }
  if (!nonEmpty(b.why_now)) fail("S03-why-now", "why_now is required: say why this is being asked now");
  if (![0, 1, 2, 3].includes(b.level as number)) fail("S04-level", "level must be 0, 1, 2 or 3");
  if (!nonEmpty(b.level_reason)) fail("S05-level-reason", "level_reason is required");
  if (!["easy", "costly", "one_way"].includes(b.stakes?.reversibility as string)) {
    fail("S06-stakes", "stakes.reversibility must be easy, costly or one_way");
  }
  const needsOptions = ["choose", "approve", "clarify", "revisit"].includes(b.kind as string);
  const options = Array.isArray(b.options) ? b.options : [];
  if (b.options !== undefined && !Array.isArray(b.options)) fail("S07-options", "Supply options as a list.");
  if (needsOptions && options.length < 2) fail("S07-options", "this kind needs at least two options");
  if (b.sealed_ballot !== undefined) {
    const limit = b.sealed_ballot?.note_limit;
    if (b.kind !== "choose" || b.category !== "design" || b.level !== 3 || b.stakes?.reversibility !== "one_way"
        || b.default || b.recommendation || b.skip_if || options.some(o => o?.authorization)
        || (b.sealed_ballot?.repeat_test !== undefined && b.sealed_ballot.repeat_test !== true)
        || typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0 || limit > 10000) {
      fail("S31-blind-candidates", "Use sealed_ballot on a one-way level-3 design choice without a default, recommendation, authorization or skip rule. Set note_limit to 0–10000.");
    }
  }
  const ids = new Set<string>();
  for (const [i, o] of options.entries()) {
    if (!nonEmpty(o?.id) || !itemId.test(o.id)) fail("S08-option-id", `option ${i + 1} needs an id of letters, digits, - or _`);
    else if (ids.has(o.id)) fail("S08-option-id", `option id ${o.id} is used twice`);
    else ids.add(o.id);
    if (!nonEmpty(o?.label)) fail("S09-option-label", `option ${o?.id ?? i + 1} needs a label`);
    if (!nonEmpty(o?.consequence)) fail("S10-consequence", `option ${o?.id ?? i + 1} needs a consequence line: what happens if it's chosen`);
    const a = o?.authorization;
    if (a !== undefined && !(nonEmpty(a?.action) && nonEmpty(a?.target) && nonEmpty(a?.scope))) {
      fail("S11-authorization", `option ${o?.id ?? i + 1}'s authorization needs action, target and scope`);
    }
  }
  if (b.kind === "approve" && !options.some((o) => o?.authorization)) {
    fail("S12-approve-authorization", "an approve request needs at least one option with an authorization");
  }
  if (b.recommendation !== undefined) {
    if (!b.recommendation || !ids.has(b.recommendation.option)) fail("S13-recommendation", "recommendation.option must name an option");
  }
  if (b.default !== undefined) {
    if (!b.default || !ids.has(b.default.option)) fail("S14-default", "default.option must name an option");
    if (!nonEmpty(b.default?.consequence)) fail("S14-default", "the default needs its own consequence line");
    if (b.level === 3) fail("S15-default-level", "a level-3 request can't carry a default: it always waits for the person");
  }
  if (b.basis?.files !== undefined && !(Array.isArray(b.basis.files) && b.basis.files.every(nonEmpty))) {
    fail("S16-basis", "basis.files must be a list of paths");
  }
  if (b.kind === "handoff" || b.steps !== undefined) {
    const steps = checkedItems(b.steps, "steps", "S17-handoff", ["actor", "machine", "shell", "command", "expected_result", "why_person"], fail);
    for (const step of steps) if (typeof step.tested !== "boolean") fail("S17-handoff", "each step needs a tested true or false value");
  }
  if (b.kind === "accept" || b.goals !== undefined) {
    out.push(...checkGoals(b.goals, "S18-accept"));
  }
  if (b.kind === "assumptions" || b.assumptions !== undefined) {
    checkedItems(b.assumptions, "assumptions", "S19-assumptions", ["statement", "consequence"], fail);
  }
  if (b.previews !== undefined && (!Array.isArray(b.previews) || b.previews.some((preview) =>
    !preview || !nonEmpty(preview.label)
    || ("text" in preview ? !nonEmpty(preview.text)
      : !["image/png", "image/jpeg", "image/webp"].includes(preview.media_type)
        || typeof preview.data !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(preview.data))))) {
    fail("S20-preview", "previews need a label and plain text or a base64 PNG, JPEG or WebP image");
  }
  if (b.kind === "choose" && !["design", "approach", "priority", "process", "naming", "other"].includes(b.category ?? "")) {
    fail("S22-category", "Choose a category: design, approach, priority, process, naming or other.");
  }
  if (b.kind === "clarify" && options.length >= 2 && options.every(o => nonEmpty(o?.label))
      && new Set(options.map(o => o.label.trim().toLowerCase())).size < 2) {
    fail("S27-readings", "State your interpretation and at least one distinct alternative in the option labels.");
  }
  if (b.kind === "approve" && options.some(o => o?.authorization)) {
    const authorized = options.filter(o => o?.authorization);
    const differentScope = (left: typeof authorized[number], right: typeof authorized[number]) =>
      left.authorization!.target !== right.authorization!.target || left.authorization!.scope !== right.authorization!.scope;
    const narrower = authorized.some(o => authorized.some(other => o !== other && differentScope(o, other)
      && (o.narrower_than === other.id || (o.narrower_than === undefined && o.id === "narrow"))));
    if (options.some(o => o?.narrower_than !== undefined && (!o.authorization || !authorized.some(other =>
      other.id === o.narrower_than && other !== o && differentScope(o, other))))) {
      fail("S23-narrower", "narrower_than must name another authorized option with a different scope.");
    } else if (!narrower && !nonEmpty(b.narrowing_reason)) {
      fail("S23-narrower", "Offer a narrower authorized scope, or explain in narrowing_reason why the action cannot be split.");
    }
    if (!Array.isArray(b.evidence) || !b.evidence.some(hasDatedEvidence)) {
      if (!shared?.evidence?.some(hasDatedEvidence)) {
        fail("S24-approval-evidence", "Include dated evidence with a claim and source for the action being approved.");
      }
    }
  }
  if (b.kind === "revisit") {
    const spec = b.revisit && typeof b.revisit === "object" ? b.revisit : undefined;
    if (!nonEmpty(spec?.decision) || !persistedRef.test(spec.decision)) {
      fail("S32-revisit", "revisit.decision must name the logged decision by its request id, for example R-20261122-0a1b2c3d.");
    }
    if (!nonEmpty(spec?.original_basis) || !nonEmpty(spec?.change)) {
      fail("S32-revisit", "Say what the decision rested on in revisit.original_basis and what is different now in revisit.change.");
    }
    if (options.length !== REVISIT_OUTCOMES.length || !REVISIT_OUTCOMES.every((id) => ids.has(id))) {
      fail("S32-revisit", "A revisit offers exactly three options with the ids keep, amend and reverse.");
    }
    if (!(Array.isArray(b.evidence) && b.evidence.some(hasDatedEvidence)) && !shared?.evidence?.some(hasDatedEvidence)) {
      fail("S32-revisit", "Include dated evidence with a claim and source for what changed.");
    }
    if (b.default !== undefined) fail("S32-revisit", "A revisit can't carry a default: it always waits for the person.");
    if (b.level !== 2 && b.level !== 3) fail("S32-revisit", "A revisit asks the person, so use level 2 or 3.");
  } else if (b.revisit !== undefined) {
    fail("S32-revisit", "Use a revisit request to reconsider a logged decision.");
  }
  if (b.narrowing_reason !== undefined && !nonEmpty(b.narrowing_reason)) {
    fail("S26-fields", "Give a nonempty explanation for an indivisible action.");
  }
  if (b.evidence !== undefined && (!Array.isArray(b.evidence) || b.evidence.some(e => !e || typeof e !== "object" || Array.isArray(e)))) {
    fail("S26-fields", "Supply evidence as a list of evidence objects.");
  }
  if (b.glossary !== undefined && (!b.glossary || typeof b.glossary !== "object" || Array.isArray(b.glossary)
      || Object.entries(b.glossary).some(([term, meaning]) => !nonEmpty(term) || !nonEmpty(meaning)))) {
    fail("S26-fields", "Map each glossary term to a nonempty definition.");
  }
  for (const list of [b.depends_on, b.tags, b.related]) {
    if (list !== undefined && (!Array.isArray(list) || !list.every(nonEmpty))) {
      fail("S26-fields", "Use an array of nonempty identifiers for dependencies, related requests and tags.");
      break;
    }
  }
  if (b.skip_if !== undefined) {
    if (!Array.isArray(b.skip_if) || b.skip_if.some((rule) => !rule || typeof rule !== "object" || Array.isArray(rule)
        || !nonEmpty(rule.card) || !nonEmpty(rule.option) || (rule.reason !== undefined && !nonEmpty(rule.reason)))) {
      fail("S26-fields", "Each skip_if entry needs nonempty card and option identifiers.");
    }
  }
  const waived = new Set<string>();
  if (b.waivers !== undefined) {
    if (!Array.isArray(b.waivers)) fail("S25-waiver", "Supply waivers as a list of heuristic rule IDs and reasons.");
    else for (const w of b.waivers) {
      if (!w || !QUALITY_RULES.some(rule => rule === w.rule) || !nonEmpty(w.reason) || waived.has(w.rule)) {
        fail("S25-waiver", "Each waiver needs a known heuristic rule ID and a nonempty reason. List a rule only once.");
      } else waived.add(w.rule);
    }
  }
  for (const laneFailure of checkLaneRules(b)) out.push(laneFailure);
  if (out.length) return out;
  const warnings = qualityWarnings(b as RequestBody, shared);
  for (const rule of waived) {
    if (!warnings.some(w => w.rule === rule)) fail("S25-waiver", "Remove the unused waiver for " + rule + ".");
  }
  for (const warning of warnings) {
    if (!waived.has(warning.rule)) out.push({ ...warning, waivable: true });
  }
  return out;
}

export const intentFailure: CheckFailure = { rule: "S28-intent", waivable: false,
  message: "State what was asked, what you are doing, and the scope changes with reasons (or none). An optional task title must be a single line of 1 to 80 characters." };

export function validTaskTitle(value: unknown): value is string {
  return nonEmpty(value) && value === value.trim() && [...value].length <= 80 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
}

/** Match the ordered draft without resending large previews. Object key order is immaterial. */
export function reviewRequestsHash(requests: readonly unknown[]): string {
  const normalized = requests.map((req) => {
    if (req && typeof req === "object" && !Array.isArray(req) && (req as Partial<RequestBody>).kind === "judge") {
      const blind = normalizeBlind((req as Partial<RequestBody>).blind);
      if (typeof blind !== "string") return { ...(req as Record<string, unknown>), blind };
    }
    return req;
  });
  const json = JSON.stringify(normalized, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash("sha256").update(json).digest("hex");
}

export function validReviewIntent(value: unknown): value is ReviewIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const intent = value as Record<string, unknown>;
  if (!nonEmpty(intent.asked) || !nonEmpty(intent.doing)) return false;
  if (intent.task_title !== undefined && !validTaskTitle(intent.task_title)) return false;
  if (intent.already_done !== undefined && !nonEmpty(intent.already_done)) return false;
  if (intent.shared_glossary !== undefined) {
    if (!intent.shared_glossary || typeof intent.shared_glossary !== "object" || Array.isArray(intent.shared_glossary)
        || Object.entries(intent.shared_glossary).some(([term, meaning]) => !nonEmpty(term) || !nonEmpty(meaning))) {
      return false;
    }
  }
  if (intent.shared_evidence !== undefined) {
    if (!Array.isArray(intent.shared_evidence)
        || intent.shared_evidence.some((e) => !hasDatedEvidence(e) || !["observed", "inferred"].includes((e as { kind?: string }).kind ?? ""))) {
      return false;
    }
  }
  const scope = intent.scope_delta;
  const changes = ["narrowed", "deferred", "added"] as const;
  return scope === "none" || (!!scope && typeof scope === "object" && !Array.isArray(scope)
    && changes.every(k => {
      const entries = (scope as Record<string, unknown>)[k];
      return Array.isArray(entries) && entries.every(entry => nonEmpty(entry?.item) && nonEmpty(entry?.reason));
    }));
}

const persistedRef = /^R-\d{8}-[0-9a-f]{8}(?:@\d+)?$/;

/** Verify D4 eligibility rules for any card that declares a default. */
export function defaultEligibilityProblem(body: RequestBody): string | undefined {
  const declared = body.default;
  if (!declared) return undefined;
  if (body.level !== 2 || body.stakes.reversibility !== "easy") {
    return "defaults apply only to level-2 easy-to-undo requests";
  }
  if (body.kind !== "choose" && body.kind !== "clarify") {
    return `defaults are not allowed on ${body.kind} requests`;
  }
  if (body.kind === "choose" && !["approach", "priority", "process"].includes(body.category ?? "")) {
    return `design, naming and other choices must wait for the person (category ${String(body.category ?? "unset")})`;
  }
  const eligibility = declared.eligibility;
  if (!eligibility) return undefined;
  if (eligibility.local !== true || eligibility.scope_delta !== "none"
      || !nonEmpty(eligibility.undo) || !nonEmpty(eligibility.authority)) {
    return "default.eligibility needs local: true, scope_delta: \"none\", undo and authority";
  }
  if (eligibility.size !== "small" && (eligibility.size !== "larger-technical"
      || eligibility.panel?.requested_by_person !== true || !nonEmpty(eligibility.panel.finding))) {
    return "larger-technical defaults require panel.requested_by_person: true and panel.finding";
  }
  const option = body.options?.find((o) => o.id === declared.option);
  if (!option?.authorization) {
    return `default option ${declared.option} needs an authorization to be claimed`;
  }
  return undefined;
}

/** The file form of a batch carries its author's intent alongside the request bodies. */
export function checkDocument(input: Record<string, unknown>, opts: { strictDefaults?: boolean } = {}): CheckFailure[] {
  if (!Object.hasOwn(input, "review") || Object.hasOwn(input, "kind")) return checkRequest(input);
  const review = input.review as { intent?: unknown; requests?: unknown[] } | null;
  const problems: CheckFailure[] = validReviewIntent(review?.intent) ? [] : [intentFailure];
  if (!Array.isArray(review?.requests) || !review.requests.length) {
    return [...problems, { rule: "S00-shape", waivable: false, message: "Include at least one request in the review." }];
  }
  const intentObj = validReviewIntent(review?.intent) ? review.intent : undefined;
  const shared: SharedContext | undefined = intentObj && (intentObj.shared_glossary || intentObj.shared_evidence)
    ? { glossary: intentObj.shared_glossary, evidence: intentObj.shared_evidence } : undefined;
  const draftPositions = new Map<string, number>();
  review.requests.forEach((card, index) => {
    for (const issue of checkRequest(card, shared)) problems.push({ ...issue, message: `Request ${index + 1}. ${issue.message}` });
    if (card && typeof card === "object" && !Array.isArray(card)) {
      const body = card as Partial<RequestBody>;
      if (nonEmpty(body.id)) {
        if (draftPositions.has(body.id)) {
          problems.push({ rule: "S30-depends-order", waivable: false,
            message: `Request ${index + 1}. Draft id "${body.id}" is already used by request ${draftPositions.get(body.id)! + 1}.` });
        } else draftPositions.set(body.id, index);
      }
      if (body.default && body.stakes?.reversibility && body.kind && body.level !== undefined) {
        const problem = defaultEligibilityProblem(body as RequestBody);
        if (problem) problems.push({ rule: "S29-default-eligibility", waivable: false, message: `Request ${index + 1}. ${problem}` });
        else if (opts.strictDefaults && !body.default.eligibility) {
          problems.push({ rule: "S29-default-eligibility", waivable: false,
            message: `Request ${index + 1}. Include default.eligibility (local, scope_delta, undo, authority, size) before staging a claimable default.` });
        }
      }
    }
  });
  review.requests.forEach((card, index) => {
    if (!card || typeof card !== "object" || Array.isArray(card)) return;
    const deps = (card as Partial<RequestBody>).depends_on;
    if (!Array.isArray(deps)) return;
    for (const dep of deps) {
      if (!nonEmpty(dep)) continue;
      if (draftPositions.has(dep)) {
        const target = draftPositions.get(dep)!;
        if (target >= index) {
          problems.push({ rule: "S30-depends-order", waivable: false,
            message: `Request ${index + 1}. depends_on "${dep}" must appear earlier in the review (found at request ${target + 1}).` });
        }
      } else if (!persistedRef.test(dep)) {
        problems.push({ rule: "S30-depends-order", waivable: false,
          message: `Request ${index + 1}. depends_on "${dep}" does not match an earlier card in this batch or an existing request ID.` });
      }
    }
  });
  return problems;
}
