import {
  type BareCandidate,
  findAllBareJson,
  findClosedBareJson,
  isBracketedProse,
  isInsideSpan,
  leadingContainer,
  scanBareJson,
} from "./bare.js";
import { type FenceMatch, findAllCodeFences } from "./fences.js";
import { repairJson } from "./repair.js";
import { findAllTagMatches, findThinkingSpans, type TagMatch } from "./tags.js";

export interface ExtractOptions {
  /**
   * Tag names to look for. All configured tags are scanned across the
   * whole input; the match selected is then chosen by `pickLast`. Tag
   * order in this array does NOT affect priority.
   *
   * @default ["result", "json", "output"]
   */
  tags?: string[];

  /**
   * When multiple tag matches are found anywhere in the input, this
   * controls which one is preferred:
   *  - `true`  → the match whose closing tag appears **last** in the text.
   *               Best for "example earlier, real answer at the end" prompts.
   *  - `false` → the match whose opening tag appears **first**.
   *
   * Note that `extractJson` will still try the *other* tag matches as
   * fallbacks if the preferred one fails to parse.
   *
   * @default true
   */
  pickLast?: boolean;

  /**
   * Whether to also try fenced code blocks (```json ... ``` or ``` ... ```)
   * when no tag candidate yields valid JSON.
   *
   * @default true
   */
  tryCodeFence?: boolean;

  /**
   * Whether to fall back to scanning for balanced `{...}` or `[...]` in
   * the raw text when no tag and no fence yields valid JSON.
   *
   * @default true
   */
  tryBareJson?: boolean;

  /**
   * Whether to repair the extracted string before `JSON.parse`.
   * Fixes trailing commas, single quotes, comments, unquoted keys, etc.
   *
   * @default true
   */
  repair?: boolean;

  /**
   * What to do when the answer was cut off mid-JSON (for example by a token
   * limit): the answer tag or bare JSON runs to the end of the text with
   * strings or brackets still open.
   *  - `false` → `extractJson` / `extractJsonWith` throw an
   *    {@link LlmJsonExtractError} with `truncated: true`, so you can retry
   *    with a larger limit instead of using partial data. An earlier example
   *    echoed from your prompt is not returned in its place.
   *  - `true`  → repair closes the open strings and containers and the
   *    partial JSON is returned (or validated) like any other candidate.
   *
   * A missing closing tag alone is not truncation: with a stop sequence such
   * as `</result>`, complete JSON before it is used as usual.
   *
   * @default false
   */
  allowTruncated?: boolean;
}

const DEFAULT_TAGS = ["result", "json", "output"];

export class LlmJsonExtractError extends Error {
  readonly stage: "extract" | "parse" | "validate";
  readonly raw: string;
  readonly extracted: string | null;
  /**
   * The answer was cut off mid-JSON and `allowTruncated` was not set.
   * `extracted` holds the partial JSON. Retrying with a larger output limit
   * usually helps more than re-prompting.
   */
  readonly truncated: boolean;

  constructor(opts: {
    message: string;
    stage: "extract" | "parse" | "validate";
    raw: string;
    extracted: string | null;
    cause?: unknown;
    truncated?: boolean;
  }) {
    super(opts.message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = "LlmJsonExtractError";
    this.stage = opts.stage;
    this.raw = opts.raw;
    this.extracted = opts.extracted;
    this.truncated = opts.truncated ?? false;
  }
}

/**
 * Collect all candidate JSON strings from the input, ordered by preference.
 *
 * Order:
 *   1. The preferred tag match (latest or earliest, per `pickLast`).
 *   2. Other tag matches, in document order.
 *   3. Fenced code blocks (```json``` preferred, then bare ``` ```), in document order.
 *   4. Bare balanced `{...}` / `[...]` runs in the text, in document order,
 *      followed by a still-open container that runs to the end of the text
 *      (truncated output). Bracketed prose such as `[1]` or `[Thinking]`
 *      (an array with no quotes, colons, or nested containers) is tried last.
 *
 * A tag whose closing tag never appears yields its body up to the end of the
 * text (a stop sequence, or output cut off mid-answer). Cut-off candidates
 * are listed here regardless of `allowTruncated`; that option only affects
 * {@link extractJson} and {@link extractJsonWith}. When a tag or fence body starts with a
 * complete container followed by more text, that container alone is added
 * right after the full body.
 *
 * Strategies 3 and 4 can be disabled via options. Use this when you want
 * to inspect or try parsing candidates yourself.
 */
export function extractJsonCandidates(text: string, options: ExtractOptions = {}): string[] {
  return collectCandidates(text, options).candidates.map((candidate) => candidate.text);
}

interface Candidate {
  text: string;
  /** Cut off mid-JSON, or a fragment inside such a cut-off container. */
  truncated: boolean;
}

function collectCandidates(
  text: string,
  options: ExtractOptions,
): { candidates: Candidate[]; cutOff: Candidate | null } {
  const tags = options.tags ?? DEFAULT_TAGS;
  const pickLast = options.pickLast ?? true;
  const tryCodeFence = options.tryCodeFence ?? true;
  const tryBareJson = options.tryBareJson ?? true;

  const primary: Candidate[] = [];
  const deferred: Candidate[] = [];
  const primarySeen = new Set<string>();
  const deferredSeen = new Set<string>();
  const makePush =
    (target: Candidate[], seen: Set<string>) =>
    (s: string | null | undefined, truncated = false): Candidate | null => {
      if (s === null || s === undefined) return null;
      const trimmed = s.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) return null;
      seen.add(trimmed);
      const candidate = { text: trimmed, truncated };
      target.push(candidate);
      return candidate;
    };
  const pushPrimary = makePush(primary, primarySeen);
  const pushDeferred = makePush(deferred, deferredSeen);

  // Offer the full body first (it may be NDJSON or a primitive), then any
  // container embedded inside prose in the body:
  //  - `{...}\nHope this helps!` → leading container (fast path)
  //  - `Here is the JSON:\n{...}` → inner fences / bare containers
  //  - `Here is the JSON:\n{"a": [1, 2` (cut off) → truncated tail container
  const pushBody = (
    push: (s: string | null | undefined, truncated?: boolean) => Candidate | null,
    body: string,
    truncated = false,
  ): Candidate | null => {
    const candidate = push(body, truncated);
    const trimmed = body.trim();
    if (trimmed[0] === "{" || trimmed[0] === "[") {
      push(leadingContainer(trimmed));
    } else if (truncated) {
      if (trimmed.includes("{") || trimmed.includes("[")) {
        const tail = findAllBareJson(trimmed).find((b) => b.tail);
        if (tail !== undefined) push(tail.text, true);
      }
    } else {
      if (trimmed.includes("```") || trimmed.includes("~~~")) {
        for (const f of findAllCodeFences(trimmed)) {
          if (!f.truncated) push(f.body);
        }
      }
      if (trimmed.includes("{") || trimmed.includes("[")) {
        for (const span of findClosedBareJson(trimmed, scanBareJson(trimmed, true)).spans) {
          const inner = trimmed.slice(span.start, span.end + 1);
          if (!isBracketedProse(inner)) push(inner);
        }
      }
    }
    return candidate;
  };

  // Reasoning blocks (`<think>`, `<thinking>`, `<reasoning>`, etc.) frequently
  // contain draft JSON or prompt examples. Deprioritize candidates strictly
  // inside them so the final answer outside wins, while keeping them as a
  // fallback if nothing else exists.
  const thinkingSpans = findThinkingSpans(text, tags);
  // The answer that was cut off, when it is the one we would have used.
  let cutOff: Candidate | null = null;

  // Strategy 1: all tag matches, with the preferred one first.
  const tagMatches = findAllTagMatches(text, tags);
  const primaryTags: TagMatch[] = [];
  const thinkingTags: TagMatch[] = [];
  for (const m of tagMatches) {
    if (isInsideSpan(m.start, m.end, thinkingSpans)) thinkingTags.push(m);
    else primaryTags.push(m);
  }
  const pushTagGroup = (
    group: TagMatch[],
    push: (s: string | null | undefined, truncated?: boolean) => Candidate | null,
    trackCutOff: boolean,
  ): void => {
    if (group.length === 0) return;
    const sortedByDocPos = [...group].sort((a, b) => a.start - b.start);
    const preferred = pickLast ? [...group].sort((a, b) => a.end - b.end).pop() : sortedByDocPos[0];
    if (preferred !== undefined) {
      const candidate = pushBody(push, preferred.body, preferred.truncated);
      if (trackCutOff && preferred.truncated) cutOff = candidate;
    }
    for (const m of sortedByDocPos) pushBody(push, m.body, m.truncated);
  };
  pushTagGroup(primaryTags, pushPrimary, true);
  pushTagGroup(thinkingTags, pushDeferred, false);

  // Strategy 2: code fences in document order (labeled json/jsonc/json5 before bare).
  if (tryCodeFence) {
    const fences = findAllCodeFences(text);
    const primaryFences: FenceMatch[] = [];
    const thinkingFences: FenceMatch[] = [];
    for (const f of fences) {
      if (isInsideSpan(f.start, f.end, thinkingSpans)) thinkingFences.push(f);
      else primaryFences.push(f);
    }
    // If primary tags were found, tags are the primary strategy and trailing
    // unclosed fences are chatter; otherwise a cut-off fence is the truncated answer.
    const hasPrimaryTags = primaryTags.length > 0;
    if (pickLast && !hasPrimaryTags) {
      const truncatedFence = primaryFences.find((f) => f.truncated);
      if (truncatedFence !== undefined) {
        const candidate = pushBody(pushPrimary, truncatedFence.body, true);
        if (cutOff === null) cutOff = candidate;
      }
    }
    for (const f of primaryFences) {
      const candidate = pushBody(pushPrimary, f.body, f.truncated);
      if (f.truncated && !hasPrimaryTags && cutOff === null) cutOff = candidate;
    }
    for (const f of thinkingFences) pushBody(pushDeferred, f.body, f.truncated);
  }

  // Strategy 3: bare balanced JSON runs.
  // Bracketed prose (`[1]` citations, `[Thinking]`, Markdown links) is valid
  // or repairable JSON too, so it only gets a turn after real-looking data.
  if (tryBareJson) {
    // A cut-off bare container is the answer only when nothing explicit (a
    // tag or fence outside thinking) came first; after one, it is trailing chatter.
    const explicit = primary.length > 0;
    const primaryProse: BareCandidate[] = [];
    const thinkingProse: BareCandidate[] = [];
    for (const b of findAllBareJson(text, thinkingSpans)) {
      const inThinking = isInsideSpan(b.start, b.end, thinkingSpans);
      if (isBracketedProse(b.text)) {
        (inThinking ? thinkingProse : primaryProse).push(b);
        continue;
      }
      if (inThinking) {
        pushDeferred(b.text, b.truncated);
      } else {
        const candidate = pushPrimary(b.text, b.truncated);
        if (b.tail && !explicit && cutOff === null) cutOff = candidate;
      }
    }
    for (const b of primaryProse) pushPrimary(b.text, b.truncated);
    for (const b of thinkingProse) pushDeferred(b.text, b.truncated);
  }

  const candidates = [...primary];
  for (const candidate of deferred) {
    if (!primarySeen.has(candidate.text)) candidates.push(candidate);
  }
  return { candidates, cutOff };
}

/**
 * Candidates `extractJson` and `extractJsonWith` may use. Unless
 * `allowTruncated` is set, a cut-off answer throws rather than letting an
 * earlier candidate (such as an echoed example) or a fragment stand in for it.
 */
function usableCandidates(text: string, options: ExtractOptions): string[] {
  const allowTruncated = options.allowTruncated ?? false;
  const { candidates, cutOff } = collectCandidates(text, options);
  if (!allowTruncated && cutOff !== null) throw truncatedError(text, cutOff.text);
  const usable = candidates.filter((candidate) => allowTruncated || !candidate.truncated);
  if (usable.length === 0) {
    const truncated = candidates.find((candidate) => candidate.truncated);
    if (truncated !== undefined) throw truncatedError(text, truncated.text);
    throw new LlmJsonExtractError({
      message: "No JSON-like content found in input",
      stage: "extract",
      raw: text,
      extracted: null,
    });
  }
  return usable.map((candidate) => candidate.text);
}

function truncatedError(text: string, extracted: string): LlmJsonExtractError {
  return new LlmJsonExtractError({
    message:
      "The output appears to be cut off before the JSON was complete (for example by a " +
      "token limit). Pass allowTruncated: true to repair and use the partial JSON.",
    stage: "extract",
    raw: text,
    extracted,
    truncated: true,
  });
}

/**
 * Extract a JSON string from LLM output without parsing it.
 *
 * Returns the **preferred** candidate (first entry of {@link extractJsonCandidates}),
 * or `null` if nothing JSON-shaped is found. For parse-aware fallback across
 * multiple candidates, use {@link extractJson}.
 */
export function extractJsonString(text: string, options: ExtractOptions = {}): string | null {
  const [first] = extractJsonCandidates(text, options);
  return first ?? null;
}

/**
 * Extract and parse JSON from LLM output.
 *
 * Each candidate from {@link extractJsonCandidates} is tried in order;
 * the first one that successfully parses (after optional repair)
 * is returned. Throws {@link LlmJsonExtractError} if no candidate
 * parses, none was found, or the answer was cut off and `allowTruncated`
 * is not set.
 */
export function extractJson(text: string, options: ExtractOptions = {}): unknown {
  const candidates = usableCandidates(text, options);
  const repair = options.repair ?? true;
  // Two-pass: prefer object/array results over primitives, because repair can
  // turn bare words ("nope") into JSON strings, which would mask a
  // later candidate that holds the real structured answer.
  let firstError: { error: unknown; extracted: string } | undefined;
  let primitiveFallback: { value: unknown; extracted: string } | undefined;
  for (const candidate of candidates) {
    const parsed = tryParse(candidate, repair);
    if (parsed.ok) {
      if (isStructured(parsed.value)) return parsed.value;
      if (primitiveFallback === undefined) {
        primitiveFallback = { value: parsed.value, extracted: candidate };
      }
      continue;
    }
    if (firstError === undefined) {
      firstError = { error: parsed.error, extracted: candidate };
    }
  }
  if (primitiveFallback !== undefined) return primitiveFallback.value;
  const error = firstError?.error;
  throw new LlmJsonExtractError({
    message: `JSON.parse failed for all candidates: ${
      error instanceof Error ? error.message : String(error)
    }`,
    stage: "parse",
    raw: text,
    extracted: firstError?.extracted ?? null,
    cause: error,
  });
}

/**
 * Schema-like object exposing a `parse(unknown) => T` method.
 *
 * Matches the shape of zod (`z.ZodType`), or any custom validator that
 * follows the same convention. Pass the schema directly to
 * {@link extractJsonWith} instead of `(x) => schema.parse(x)` — the
 * library binds the call internally so `this` is preserved and TypeScript's
 * `unbound-method` lint rule is sidestepped.
 */
export interface Validator<T> {
  parse: (value: unknown) => T;
}

/**
 * Validation issue reported by a {@link StandardSchemaV1} validator.
 */
export interface StandardSchemaIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

/**
 * Minimal structural subset of Standard Schema v1 (`~standard`), implemented
 * natively by zod (3.24+ / 4+), valibot (1+), arktype (2+), and others.
 * Only synchronous schemas are supported by {@link extractJsonWith}.
 */
export interface StandardSchemaV1<Output = unknown> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) =>
      | { readonly value: Output; readonly issues?: undefined }
      | { readonly issues: ReadonlyArray<StandardSchemaIssue> }
      | Promise<
          | { readonly value: Output; readonly issues?: undefined }
          | { readonly issues: ReadonlyArray<StandardSchemaIssue> }
        >;
  };
}

/**
 * Extract, parse, and validate JSON from LLM output.
 *
 * Accepts:
 *  - a {@link Validator} (anything with a `.parse(unknown) => T` method, e.g. a zod schema),
 *  - a {@link StandardSchemaV1} schema (valibot, arktype, zod, etc.), or
 *  - a plain `(unknown) => T` function (for ad-hoc checks or custom libraries).
 *
 * Candidates that parse but fail validation are skipped in favor of the
 * next candidate. This handles cases where an earlier candidate happens
 * to be valid JSON but isn't the answer (e.g. a stray object literal in
 * prose).
 *
 * @example
 *   // zod, valibot, arktype — pass the schema directly
 *   const User = z.object({ name: z.string(), age: z.number() });
 *   const user = extractJsonWith(text, User);
 *
 * @example
 *   // plain function validator
 *   const user = extractJsonWith(text, (x) => assertUser(x));
 */
export function extractJsonWith<T>(
  text: string,
  validator: Validator<T>,
  options?: ExtractOptions,
): T;
export function extractJsonWith<T>(
  text: string,
  validator: StandardSchemaV1<T>,
  options?: ExtractOptions,
): T;
export function extractJsonWith<T>(
  text: string,
  validate: (value: unknown) => T,
  options?: ExtractOptions,
): T;
export function extractJsonWith<T>(
  text: string,
  validator: Validator<T> | StandardSchemaV1<T> | ((value: unknown) => T),
  options: ExtractOptions = {},
): T {
  const validate = toValidateFn(validator);
  const candidates = usableCandidates(text, options);
  const repair = options.repair ?? true;
  // Two passes: try structured (object/array) candidates first, then primitives.
  // Validators that reject primitives won't be tricked by repair turning
  // stray words into JSON strings.
  let lastError: unknown;
  let lastCandidate: string | null = null;
  let lastStage: "parse" | "validate" = "parse";
  // Remember the first structured validation failure so a later primitive
  // candidate failing validation cannot overwrite it, and remember the first
  // parse failure in case no candidate parses at all.
  let structuredValidationError: { error: unknown; extracted: string } | undefined;
  let firstParseError: { error: unknown; extracted: string } | undefined;
  const primitives: { value: unknown; extracted: string }[] = [];
  for (const candidate of candidates) {
    lastCandidate = candidate;
    const parsed = tryParse(candidate, repair);
    if (!parsed.ok) {
      if (lastStage === "parse") {
        lastError = parsed.error;
      }
      if (firstParseError === undefined) {
        firstParseError = { error: parsed.error, extracted: candidate };
      }
      continue;
    }
    if (!isStructured(parsed.value)) {
      primitives.push({ value: parsed.value, extracted: candidate });
      continue;
    }
    try {
      return validate(parsed.value);
    } catch (err) {
      if (err instanceof AsyncValidatorError) throw new TypeError(err.message);
      lastStage = "validate";
      lastError = err;
      if (structuredValidationError === undefined) {
        structuredValidationError = { error: err, extracted: candidate };
      }
    }
  }
  for (const p of primitives) {
    lastCandidate = p.extracted;
    try {
      return validate(p.value);
    } catch (err) {
      if (err instanceof AsyncValidatorError) throw new TypeError(err.message);
      lastStage = "validate";
      lastError = err;
    }
  }
  if (structuredValidationError !== undefined) {
    lastStage = "validate";
    lastError = structuredValidationError.error;
    lastCandidate = structuredValidationError.extracted;
  } else if (lastStage === "parse" && firstParseError !== undefined) {
    lastError = firstParseError.error;
    lastCandidate = firstParseError.extracted;
  }
  throw new LlmJsonExtractError({
    message: `${lastStage === "parse" ? "JSON.parse" : "Validation"} failed for all candidates: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    stage: lastStage,
    raw: text,
    extracted: lastCandidate,
    cause: lastError,
  });
}

// ---------- validation & parse helpers ----------

class AsyncValidatorError extends Error {
  constructor() {
    super("Async Standard Schema validators are not supported by extractJsonWith");
  }
}

class StandardSchemaValidationError extends Error {
  readonly issues: ReadonlyArray<StandardSchemaIssue>;

  constructor(issues: ReadonlyArray<StandardSchemaIssue>) {
    super(formatStandardSchemaIssues(issues));
    this.name = "StandardSchemaValidationError";
    this.issues = issues;
  }
}

function formatStandardSchemaIssues(issues: ReadonlyArray<StandardSchemaIssue>): string {
  if (issues.length === 0) return "Validation failed";
  return issues
    .map((issue) => {
      if (issue.path === undefined || issue.path.length === 0) return issue.message;
      const path = issue.path
        .map((segment) =>
          typeof segment === "object" && segment !== null && "key" in segment
            ? String(segment.key)
            : String(segment),
        )
        .join(".");
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function isValidatorObject<T>(
  validator: Validator<T> | StandardSchemaV1<T> | ((value: unknown) => T),
): validator is Validator<T> {
  return (
    (typeof validator === "object" || typeof validator === "function") &&
    validator !== null &&
    "parse" in validator &&
    typeof validator.parse === "function"
  );
}

function isStandardSchema<T>(
  validator: Validator<T> | StandardSchemaV1<T> | ((value: unknown) => T),
): validator is StandardSchemaV1<T> {
  return (
    (typeof validator === "object" || typeof validator === "function") &&
    validator !== null &&
    "~standard" in validator &&
    typeof validator["~standard"] === "object" &&
    validator["~standard"] !== null &&
    validator["~standard"].version === 1 &&
    typeof validator["~standard"].validate === "function"
  );
}

function toValidateFn<T>(
  validator: Validator<T> | StandardSchemaV1<T> | ((value: unknown) => T),
): (value: unknown) => T {
  if (isValidatorObject(validator)) return (x) => validator.parse(x);
  if (isStandardSchema(validator)) {
    const standard = validator["~standard"];
    return (x: unknown): T => {
      const result = standard.validate(x);
      if (
        result !== null &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        throw new AsyncValidatorError();
      }
      const syncResult = result as
        | { readonly value: T; readonly issues?: undefined }
        | { readonly issues: ReadonlyArray<StandardSchemaIssue> };
      if (syncResult.issues !== undefined) {
        throw new StandardSchemaValidationError(syncResult.issues);
      }
      return syncResult.value;
    };
  }
  return validator;
}

function isStructured(value: unknown): boolean {
  return typeof value === "object" && value !== null;
}

function tryParse(
  candidate: string,
  repair: boolean,
): { ok: true; value: unknown } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: JSON.parse(candidate) };
  } catch (rawError) {
    if (!repair) return { ok: false, error: rawError };
  }

  const input = safeRepair(candidate);
  try {
    return { ok: true, value: JSON.parse(input) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

function safeRepair(input: string): string {
  try {
    return repairJson(input);
  } catch {
    // Repair failed — fall back to raw input so JSON.parse surfaces the
    // original parse error instead of the repairer's internal one.
    return input;
  }
}
