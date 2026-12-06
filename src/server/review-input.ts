import { itemPrompts } from "../core/items.js";
import type { BrowserAnswer } from "../core/engine.js";
import type { RequestBody } from "../core/types.js";

export const EXPECTED_CHOICE = "done_expected";
export const EXPECTED_OBSERVATION = "I saw the expected result.";

export const cardHasAuthorization = (body: RequestBody): boolean =>
  body.kind === "approve" || (body.options ?? []).some(option => !!option.authorization);

export interface FieldIssue { field: string; message: string }
type Reply = Pick<BrowserAnswer, "value" | "note" | "custom" | "items" | "details" | "clarify_note">;
type Result = { answer?: Reply; issue?: FieldIssue };

function enteredText(form: URLSearchParams, name: string): string | undefined {
  const value = form.get(name);
  return value?.trim() ? value : undefined;
}

// Older open tabs can still submit separate custom-answer and note fields.
export function readCardReply(body: RequestBody, index: number, form: URLSearchParams): Result {
  const text = enteredText(form, `reply-${index}`);
  const custom = enteredText(form, `custom-${index}`);
  const choice = form.get(`choice-${index}`)?.trim();
  const authorized = cardHasAuthorization(body);
  const clarification = authorized && (custom || text);
  if (clarification) return { answer: { clarify_note: clarification.trim() } };
  const note = authorized ? undefined : text || form.get(`note-${index}`)?.trim();
  const replyIssue = (message: string): Result => ({ issue: { field: `reply-${index}`, message } });
  if (!authorized && choice === "__custom__") {
    return text || custom ? { answer: { custom: text || custom } }
      : replyIssue(`Write your answer for card ${index + 1} before saving.`);
  }
  const prompts = itemPrompts(body);
  const hasItems = prompts.some((_, n) => form.get(`item-${index}-${n}`));
  if (custom && (choice || hasItems)) {
    return replyIssue(`Card ${index + 1} contains a separate written answer from an earlier form. Choose how to save it in the reply box.`);
  }
  if (custom) return { answer: { custom } };
  const hasDetails = prompts.some((_, n) => form.get(`detail-${index}-${n}`)?.trim());
  if (!hasItems && !hasDetails) {
    if (choice && !prompts.length) return { answer: { value: choice, note } };
    return text ? { answer: { custom: text } } : {};
  }

  const items: Record<string, string> = Object.create(null);
  const details: Record<string, string> = Object.create(null);
  for (const [n, prompt] of prompts.entries()) {
    const field = `item-${index}-${n}`;
    const selected = form.get(field);
    const detailField = `detail-${index}-${n}`;
    const detail = enteredText(form, detailField);
    if (body.kind === "handoff" && selected === EXPECTED_CHOICE) {
      items[prompt.id] = "done";
      details[prompt.id] = EXPECTED_OBSERVATION;
      continue;
    }
    if (!selected || !prompt.choices.includes(selected)) {
      const label = body.kind === "handoff" ? `step ${n + 1}` : `item ${n + 1}`;
      return { issue: { field, message: `Choose a result for ${label} on card ${index + 1}.` } };
    }
    if (prompt.detailsFor.includes(selected) && !detail) {
      const message = body.kind === "handoff"
        ? (selected === "blocked" ? `Describe what blocked step ${n + 1}` : `Enter your observation for step ${n + 1}`)
        : `Enter the replacement text for item ${n + 1}`;
      return { issue: { field: detailField, message: `${message} on card ${index + 1}.` } };
    }
    items[prompt.id] = selected;
    if (detail) details[prompt.id] = detail;
  }
  return { answer: { items, details, note } };
}
