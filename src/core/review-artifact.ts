import { parseAttachmentSource } from "./attachment.js";
import type { RequestBody } from "./types.js";

/** Authoring choices for a single supporting artifact, independent of the decision kind. */
export const FORMATS = {
  plan: "Compare directions or walk through milestones and trade-offs.",
  "code-review": "Inspect a particular diff, call path or before/after behavior.",
  design: "See real layouts, typography, states or component variants together.",
  prototype: "Try a flow, timing or interaction before committing to it.",
  diagram: "Follow relationships or select a step to inspect what happens.",
  deck: "Walk an audience through a sequence of ideas, one slide at a time.",
  research: "Explore an explanation, examples or the assumptions behind a finding.",
  report: "Inspect results, trends, underlying evidence and outstanding checks.",
  editor: "Adjust real values and export the changes for the agent.",
} as const;

export type Format = keyof typeof FORMATS;
export type ViewMode = "auto" | "plain" | "rich";
export interface ReviewArtifact {
  format: Format;
  /** A reference can be opened on demand. Use "decide" when inspection changes the answer. */
  use?: "decide" | "reference";
  title: string;
  source: string;
  revision: string;
  generated_at: string;
}

export function isViewMode(value: unknown): value is ViewMode {
  return value === "auto" || value === "plain" || value === "rich";
}

export function validArtifact(value: unknown): value is ReviewArtifact {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const a = value as Partial<ReviewArtifact>;
  const label = (v: unknown, max: number) => typeof v === "string" && !!v.trim() && v.length <= max && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(v);
  return typeof a.format === "string" && Object.hasOwn(FORMATS, a.format)
    && (a.use === undefined || a.use === "decide" || a.use === "reference")
    && label(a.title, 160) && label(a.revision, 160)
    && typeof a.source === "string" && parseAttachmentSource(a.source)?.mediaType === "text/html"
    && typeof a.generated_at === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(a.generated_at)
    && Number.isFinite(Date.parse(a.generated_at))
    && new Date(a.generated_at).toISOString().slice(0, 19) === a.generated_at.slice(0, 19);
}

export function openArtifact(body: RequestBody, view: ViewMode = "auto"): boolean {
  return !!body.artifact && view !== "plain" && (view === "rich" || (body.level >= 2 && body.kind !== "notice" && body.artifact.use === "decide"));
}

/** Two different grants need a side-by-side choice even when the author supplied no decision artifact. */
export function comparePermissions(body: RequestBody, view: ViewMode = "auto"): boolean {
  if (view === "plain" || body.level !== 3 || (body.kind !== "approve" && body.kind !== "choose")
      || body.sealed_ballot || openArtifact(body, view)) return false;
  const grants = (body.options ?? []).flatMap(option => option.authorization ? [option.authorization] : []);
  const first = grants[0];
  return !!first && grants.some(grant => grant.action !== first.action || grant.target !== first.target || grant.scope !== first.scope);
}
