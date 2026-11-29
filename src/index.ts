import {
  ASCII_DOUBLE_QUOTES,
  closingQuotesFor,
  DOUBLE_QUOTES,
  isSingleQuoteFamily,
  isWordCharacter,
  SINGLE_QUOTES,
} from "./quotes.js";
import { isClosedJsonContainer, isWordApostrophe, repairJson } from "./repair.js";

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
const THINKING_TAGS: readonly string[] = [
  "think",
  "thinking",
  "reasoning",
  "thought",
  "scratchpad",
];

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
  const pushBody = (
    push: (s: string | null | undefined, truncated?: boolean) => Candidate | null,
    body: string,
    truncated = false,
  ): Candidate | null => {
    const candidate = push(body, truncated);
    const trimmed = body.trim();
    if (trimmed[0] === "{" || trimmed[0] === "[") {
      push(leadingContainer(trimmed));
    } else if (!truncated) {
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
  let lastError: unknown;
  let lastCandidate: string | null = null;
  let primitiveFallback: { value: unknown; extracted: string } | undefined;
  for (const candidate of candidates) {
    lastCandidate = candidate;
    const parsed = tryParse(candidate, repair);
    if (parsed.ok) {
      if (isStructured(parsed.value)) return parsed.value;
      if (primitiveFallback === undefined) {
        primitiveFallback = { value: parsed.value, extracted: candidate };
      }
      continue;
    }
    lastError = parsed.error;
  }
  if (primitiveFallback !== undefined) return primitiveFallback.value;
  throw new LlmJsonExtractError({
    message: `JSON.parse failed for all candidates: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
    stage: "parse",
    raw: text,
    extracted: lastCandidate,
    cause: lastError,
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

// ---------- internals ----------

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

const JSON_NUMBER_TOKEN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function isDataIndicatorChar(ch: string): boolean {
  return ch === '"' || ch === "\u201c" || ch === "\u201d" || ch === ":" || ch === "{" || ch === "[";
}

function isSingleQuoteOpener(ch: string): boolean {
  return ch === "'" || ch === "`" || ch === "\u00b4" || ch === "\u2018" || ch === "\u2019";
}

function isArraySeparator(ch: string): boolean {
  return ch === "," || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || /\s/.test(ch);
}

/**
 * Arrays that are probably prose rather than data: `[Thinking]`, `[思考中]`,
 * Markdown link text, a `[1]` citation, or a `[ ]` checkbox. Anything with
 * double quotes, colons, or nested containers counts as data, as do `[]`,
 * number lists, literal lists, and Python-style `['a', 'b']` (a quote opening
 * an item).
 */
function isBracketedProse(candidate: string): boolean {
  if (candidate[0] !== "[" || !candidate.endsWith("]")) return false;
  const end = candidate.length - 1;
  if (end <= 1) return false;

  let hasComma = false;
  let hasNonSpace = false;
  let hasData = false;
  let tokenCount = 0;
  let singleSmallInt = false;
  let atItemStart = true;
  let sawProseWord = false;
  let i = 1;

  while (i < end) {
    while (i < end) {
      const ch = candidate[i]!;
      if (ch === ",") {
        hasComma = true;
        hasNonSpace = true;
        atItemStart = true;
        i++;
      } else if (isArraySeparator(ch)) {
        i++;
      } else {
        break;
      }
    }
    if (i >= end) break;
    hasNonSpace = true;

    const first = candidate[i]!;
    if (isDataIndicatorChar(first) || (atItemStart && isSingleQuoteOpener(first))) {
      return false;
    }

    const start = i;
    while (i < end) {
      const ch = candidate[i]!;
      if (isArraySeparator(ch)) break;
      if (isDataIndicatorChar(ch)) return false;
      i++;
    }
    atItemStart = false;

    if (sawProseWord) continue;
    const token = candidate.slice(start, i);
    if (token === "...") continue;
    tokenCount++;
    if (tokenCount === 1 && !hasComma && /^\d{1,3}$/.test(token)) {
      singleSmallInt = true;
      hasData = true;
      continue;
    }
    singleSmallInt = false;
    if (!LITERAL_WORDS.has(token) && !JSON_NUMBER_TOKEN.test(token)) {
      sawProseWord = true;
    } else {
      hasData = true;
    }
  }

  if (sawProseWord) return true;
  if (!hasNonSpace) return true;
  if (tokenCount === 1 && singleSmallInt && !hasComma) return true;
  return !hasData;
}

const LITERAL_WORDS: ReadonlySet<string> = new Set([
  "true",
  "false",
  "null",
  "True",
  "False",
  "None",
  "undefined",
]);

/** The complete container a body starts with, if prose follows it. */
function leadingContainer(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
  // A body ending in a closer is a whole container (or NDJSON); skip the
  // second scan of what is usually the happy path.
  const last = trimmed[trimmed.length - 1];
  if (last === "}" || last === "]") return null;
  const end = findBalancedEnd(trimmed, 0);
  if (end === null || end === trimmed.length - 1) return null;
  return trimmed.slice(0, end + 1);
}

interface TagMatch {
  body: string;
  /** No closing tag, and the JSON in the body stops mid-value. */
  truncated: boolean;
  start: number; // index of opening `<`
  end: number; // index just past closing `>`
}

function nextOpenTag(text: string, openRe: RegExp): RegExpExecArray | null {
  for (let m = openRe.exec(text); m !== null; m = openRe.exec(text)) {
    if (!m[0].endsWith("/>")) return m;
  }
  return null;
}

function findAllTagMatches(text: string, tags: readonly string[]): TagMatch[] {
  const out: TagMatch[] = [];
  const seenTags = new Set<string>();
  for (const rawTag of tags) {
    const tag = rawTag.trim();
    if (tag.length === 0) continue;
    const normalized = tag.toLowerCase();
    if (seenTags.has(normalized)) continue;
    seenTags.add(normalized);

    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // XML forbids `<` inside tag attributes; excluding it here also prevents
    // quadratic rescanning on inputs with many unclosed `<tag ` prefixes.
    const openRe = new RegExp(`<${escaped}(?:\\s[^<>]*)?>`, "gi");
    const closeRe = new RegExp(`</${escaped}\\s*>`, "gi");
    const closeAt = new RegExp(`</${escaped}\\s*>`, "iy");
    let m = nextOpenTag(text, openRe);
    while (m !== null) {
      const start = m.index;
      const bodyStart = start + m[0].length;
      const close = findTagClose(text, closeRe, closeAt, bodyStart);
      if (close === null) {
        // No closing tag follows: a stop sequence ate it, or the output was
        // cut off. Take the last opening tag's body through the end of the
        // text; repair can close truncated strings and containers.
        let last = m;
        for (
          let next = nextOpenTag(text, openRe);
          next !== null;
          next = nextOpenTag(text, openRe)
        ) {
          last = next;
        }
        const body = text.slice(last.index + last[0].length);
        out.push({ body, truncated: isCutOffBody(body), start: last.index, end: text.length });
        break;
      }
      if (close.contentEnd < close.start) {
        // An earlier unclosed mention like `I will use <result> tags:\n<result>{...}</result>`
        // or `Use <result>{} as format, then <result>{...}</result>` should not swallow
        // a later opening tag outside the balanced JSON content before `</result>`.
        openRe.lastIndex = close.contentEnd;
        let inner: RegExpExecArray | null = null;
        for (
          let next = nextOpenTag(text, openRe);
          next !== null && next.index < close.start;
          next = nextOpenTag(text, openRe)
        ) {
          inner = next;
        }
        if (inner !== null) {
          const innerStart = inner.index;
          const innerBodyStart = innerStart + inner[0].length;
          const innerClose = findTagClose(text, closeRe, closeAt, innerBodyStart);
          if (innerClose !== null) {
            out.push({
              body: text.slice(innerBodyStart, innerClose.start),
              truncated: false,
              start: innerStart,
              end: innerClose.end,
            });
            openRe.lastIndex = innerClose.end;
            m = nextOpenTag(text, openRe);
            continue;
          }
        }
      }
      out.push({
        body: text.slice(bodyStart, close.start),
        truncated: false,
        start,
        end: close.end,
      });
      openRe.lastIndex = close.end;
      m = nextOpenTag(text, openRe);
    }
  }
  return out;
}

/**
 * Find closed reasoning/thinking tag spans (`<think>`, `<thinking>`,
 * `<reasoning>`, `<thought>`, `<scratchpad>`), excluding any tag the caller
 * explicitly asked to extract from.
 */
function findThinkingSpans(text: string, excludedTags: readonly string[]): JsonSpan[] {
  if (!text.includes("<")) return [];
  const excluded = new Set(excludedTags.map((t) => t.trim().toLowerCase()));
  const spans: JsonSpan[] = [];
  for (const tag of THINKING_TAGS) {
    if (excluded.has(tag)) continue;
    const openRe = new RegExp(`<${tag}(?:\\s[^<>]*)?>`, "gi");
    const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
    let m = nextOpenTag(text, openRe);
    while (m !== null) {
      const bodyStart = m.index + m[0].length;
      const close = findClosingTag(text, closeRe, bodyStart);
      if (close === null) break;
      // If an earlier unclosed mention like `I will <think> about it.\n<think>...</think>`
      // precedes the real block, narrow the span to the innermost opening tag.
      openRe.lastIndex = bodyStart;
      let start = m.index;
      for (
        let next = nextOpenTag(text, openRe);
        next !== null && next.index < close.start;
        next = nextOpenTag(text, openRe)
      ) {
        start = next.index;
      }
      spans.push({ start, end: close.end });
      openRe.lastIndex = close.end;
      m = nextOpenTag(text, openRe);
    }
  }
  return spans.length > 0 ? outermostSpans(spans) : spans;
}

function isInsideSpan(start: number, end: number, spans: readonly JsonSpan[]): boolean {
  if (spans.length === 0) return false;
  const enclosing = firstSpanEndingAtOrAfter(spans, start);
  return enclosing !== undefined && enclosing.start <= start && end <= enclosing.end;
}

/**
 * Whether an unclosed tag or fence body holds JSON that stops mid-value, as
 * opposed to complete JSON whose closing delimiter was consumed by a stop sequence.
 */
function isCutOffBody(body: string): boolean {
  let start = skipWhitespace(body, 0);
  if (body.startsWith("```", start) || body.startsWith("~~~", start)) {
    const newline = body.indexOf("\n", start);
    if (newline === -1) return false;
    start = skipWhitespace(body, newline + 1);
  }
  const first = body[start];
  if (first === "{" || first === "[") {
    return looksLikeJsonStart(body, start) && findBalancedEnd(body, start) === null;
  }
  if (first === '"') return findJsonStringEnd(body, start) === null;
  return false;
}

function findTagClose(
  text: string,
  closeRe: RegExp,
  closeAt: RegExp,
  bodyStart: number,
): { start: number; end: number; contentEnd: number } | null {
  const jsonStart = skipWhitespace(text, bodyStart);
  const first = text[jsonStart];
  if (first === "{" || first === "[") {
    const jsonEnd = findBalancedEnd(text, jsonStart, closeAt);
    if (jsonEnd !== null) {
      const found = findClosingTag(text, closeRe, jsonEnd + 1);
      if (found !== null) return { ...found, contentEnd: jsonEnd + 1 };
    }
  }
  if (first === '"') {
    const stringEnd = findJsonStringEnd(text, jsonStart);
    if (stringEnd !== null) {
      const found = findClosingTag(text, closeRe, stringEnd + 1);
      if (found !== null) return { ...found, contentEnd: stringEnd + 1 };
    }
  }
  const found = findClosingTag(text, closeRe, bodyStart);
  return found === null ? null : { ...found, contentEnd: bodyStart };
}

function findClosingTag(
  text: string,
  closeRe: RegExp,
  startFrom: number,
): { start: number; end: number } | null {
  closeRe.lastIndex = startFrom;
  const m = closeRe.exec(text);
  if (m === null) return null;
  return { start: m.index, end: m.index + m[0].length };
}

function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i] ?? "")) i++;
  return i;
}

function findJsonStringEnd(text: string, start: number): number | null {
  if (text[start] !== '"') return null;
  let escaped = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === undefined) break;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "\n" || ch === "\r") return null;
    if (ch === '"') return i;
  }
  return null;
}

const JSON_FENCE_LANGS: ReadonlySet<string> = new Set([
  "json",
  "jsonc",
  "json5",
  "jsonl",
  "ndjson",
]);
const BLOCK_FENCE_INFO = /^([A-Za-z0-9_+-]*)[ \t]*$/;
const INLINE_JSON_FENCE_PREFIX = /^(?:json(?:c|5|l)?|ndjson)[ \t]/i;

interface FenceMatch {
  body: string;
  labeled: boolean;
  truncated: boolean;
  start: number;
  end: number;
}

function looksLikeFenceJsonBody(body: string): boolean {
  const start = skipWhitespace(body, 0);
  const first = body[start];
  return first === "{" || first === "[" || first === '"';
}

function isClosingFenceLine(
  text: string,
  lineStart: number,
  lineEnd: number,
  fenceChar: "`" | "~",
  minLen: number,
): boolean {
  let i = lineStart;
  while (i < lineEnd && (text[i] === " " || text[i] === "\t")) i++;
  const runStart = i;
  while (i < lineEnd && text[i] === fenceChar) i++;
  if (i - runStart < minLen) return false;
  while (i < lineEnd && (text[i] === " " || text[i] === "\t")) i++;
  return i === lineEnd;
}

function nextFenceOpener(
  text: string,
  from: number,
  lineEnd: number,
): { start: number; char: "`" | "~" } | null {
  const tickIdx = text.indexOf("```", from);
  const tildeIdx = text.indexOf("~~~", from);
  const validTick = tickIdx !== -1 && tickIdx < lineEnd ? tickIdx : -1;
  const validTilde = tildeIdx !== -1 && tildeIdx < lineEnd ? tildeIdx : -1;
  if (validTick === -1 && validTilde === -1) return null;
  if (validTilde === -1 || (validTick !== -1 && validTick < validTilde)) {
    return { start: validTick, char: "`" };
  }
  return { start: validTilde, char: "~" };
}

/**
 * Linear-time CommonMark-aware code fence scanner.
 *
 * Tracks open/close fence state so closing fences from non-JSON blocks (such as
 * ` ```python `) are never mis-paired as opening bare fences, supports 3+
 * backticks or tildes (`~~~`) and JSON-family language tags (`json`, `jsonc`,
 * `json5`, `jsonl`, `ndjson`), handles inline fences on a single line, and
 * detects unclosed fences at EOF (stop sequence or token-limit truncation).
 */
function findAllCodeFences(text: string): FenceMatch[] {
  const labeled: FenceMatch[] = [];
  const bare: FenceMatch[] = [];
  let openFence: {
    lang: string;
    fenceChar: "`" | "~";
    fenceLen: number;
    openStart: number;
    bodyStart: number;
  } | null = null;
  let prevLineEnd = 0;

  let lineStart = 0;
  while (lineStart <= text.length) {
    const nlIndex = text.indexOf("\n", lineStart);
    const hasNextLine = nlIndex !== -1;
    const rawLineEnd = hasNextLine ? nlIndex : text.length;
    const lineEnd =
      rawLineEnd > lineStart && text[rawLineEnd - 1] === "\r" ? rawLineEnd - 1 : rawLineEnd;
    const nextLineStart = hasNextLine ? nlIndex + 1 : text.length + 1;

    if (openFence !== null) {
      if (isClosingFenceLine(text, lineStart, lineEnd, openFence.fenceChar, openFence.fenceLen)) {
        const bodyEnd = Math.max(openFence.bodyStart, prevLineEnd);
        const body = text.slice(openFence.bodyStart, bodyEnd);
        if (JSON_FENCE_LANGS.has(openFence.lang)) {
          labeled.push({
            body,
            labeled: true,
            truncated: false,
            start: openFence.openStart,
            end: lineEnd,
          });
        } else if (openFence.lang === "") {
          bare.push({
            body,
            labeled: false,
            truncated: false,
            start: openFence.openStart,
            end: lineEnd,
          });
        }
        openFence = null;
      }
      prevLineEnd = lineEnd;
      lineStart = nextLineStart;
      continue;
    }

    let firstNonSpace = lineStart;
    while (
      firstNonSpace < lineEnd &&
      (text[firstNonSpace] === " " || text[firstNonSpace] === "\t")
    ) {
      firstNonSpace++;
    }

    let pos = firstNonSpace;
    while (pos < lineEnd) {
      const opener = nextFenceOpener(text, pos, lineEnd);
      if (opener === null) break;
      const runStart = opener.start;
      const fenceChar = opener.char;
      let runEnd = runStart + 3;
      while (runEnd < lineEnd && text[runEnd] === fenceChar) runEnd++;
      const fenceLen = runEnd - runStart;
      const closingRun = fenceChar.repeat(fenceLen);
      const rest = text.slice(runEnd, lineEnd);

      const inlineJson = INLINE_JSON_FENCE_PREFIX.exec(rest);
      if (inlineJson !== null) {
        const bodyStart = runEnd + inlineJson[0].length;
        const closeIdx = text.indexOf(closingRun, bodyStart);
        if (closeIdx !== -1 && closeIdx < lineEnd) {
          labeled.push({
            body: text.slice(bodyStart, closeIdx),
            labeled: true,
            truncated: false,
            start: runStart,
            end: closeIdx + fenceLen,
          });
          pos = closeIdx + fenceLen;
          continue;
        }
        break;
      }

      if (text[runEnd] === " " || text[runEnd] === "\t") {
        const closeIdx = text.indexOf(closingRun, runEnd + 1);
        if (closeIdx !== -1 && closeIdx < lineEnd) {
          bare.push({
            body: text.slice(runEnd + 1, closeIdx),
            labeled: false,
            truncated: false,
            start: runStart,
            end: closeIdx + fenceLen,
          });
          pos = closeIdx + fenceLen;
          continue;
        }
        if (hasNextLine && runStart === firstNonSpace && rest.trim().length === 0) {
          openFence = {
            lang: "",
            fenceChar,
            fenceLen,
            openStart: runStart,
            bodyStart: nextLineStart,
          };
        }
        break;
      }

      const infoMatch = BLOCK_FENCE_INFO.exec(rest);
      if (infoMatch !== null && hasNextLine) {
        const lang = (infoMatch[1] ?? "").toLowerCase();
        if (runStart === firstNonSpace || JSON_FENCE_LANGS.has(lang)) {
          openFence = {
            lang,
            fenceChar,
            fenceLen,
            openStart: runStart,
            bodyStart: nextLineStart,
          };
          break;
        }
      }

      pos = runEnd;
    }

    prevLineEnd = lineEnd;
    lineStart = nextLineStart;
  }

  if (openFence !== null) {
    const body = text.slice(openFence.bodyStart);
    if (JSON_FENCE_LANGS.has(openFence.lang)) {
      labeled.push({
        body,
        labeled: true,
        truncated: isCutOffBody(body),
        start: openFence.openStart,
        end: text.length,
      });
    } else if (openFence.lang === "") {
      const truncated = isCutOffBody(body);
      if (truncated || looksLikeFenceJsonBody(body)) {
        bare.push({
          body,
          labeled: false,
          truncated,
          start: openFence.openStart,
          end: text.length,
        });
      }
    }
  }

  return [...labeled, ...bare];
}

const COMMENT_GLUE = /[\p{L}_:]/u;

interface ScanState {
  stringQuotes: ReadonlySet<string> | null;
  escaped: boolean;
  lineComment: boolean;
  blockComment: boolean;
  // Omitted from resets so the whole scan remembers whether recovery is needed.
  usedAlternateQuotes?: boolean;
  recoveryRequested?: boolean;
}

function resetScanState(): ScanState {
  return { stringQuotes: null, escaped: false, lineComment: false, blockComment: false };
}

/**
 * Advance the shared string/escape/comment state machine by one character.
 * Used by both `findAllBareJson` and `findBalancedEnd` to decide whether a
 * character is consumed by string/escape/comment bookkeeping (and must be
 * ignored by brace tracking).
 *
 * Returns:
 *   consumed  — true if the char was handled here; brace logic must skip it.
 *   skipNext  — true if a two-char token (`//`, `/*`, `*\/`) also swallowed the
 *               following character; the caller should bump `i` once more.
 */
function stepScan(
  state: ScanState,
  ch: string,
  nextCh: string | undefined,
  text: string,
  index: number,
  allowAlternateQuotes = true,
): {
  consumed: boolean;
  skipNext: boolean;
} {
  if (state.escaped) {
    state.escaped = false;
    return { consumed: true, skipNext: false };
  }
  if (state.lineComment) {
    if (ch === "\n" || ch === "\r") state.lineComment = false;
    return { consumed: true, skipNext: false };
  }
  if (state.blockComment) {
    if (ch === "*" && nextCh === "/") {
      state.blockComment = false;
      return { consumed: true, skipNext: true };
    }
    return { consumed: true, skipNext: false };
  }
  // Backslash is only an escape character inside JSON strings; outside, it's
  // just literal text. Treating it as escape unconditionally would skip the
  // next character in surrounding prose and could miscount brace balance.
  if (state.stringQuotes !== null) {
    // ASCII quotes inside an alternate string may belong to later strict JSON
    // hidden by an unmatched prose opener. Keep recovery available even when
    // desynchronized brackets subsequently empty the stack.
    if (ch === '"' && state.stringQuotes !== ASCII_DOUBLE_QUOTES) state.recoveryRequested = true;
    if (ch === "\\") {
      state.escaped = true;
    } else if (state.stringQuotes.has(ch)) {
      // Word apostrophes such as O'Connor are accepted by the repairer too.
      const singleFamily = isSingleQuoteFamily(state.stringQuotes);
      if (!singleFamily || !isWordApostrophe(text, index)) {
        // An unmatched prose quote can consume the opener of a later string.
        // Remember that ambiguity even if a stray bracket later empties the stack.
        if (singleFamily && isWordCharacter(nextCh) && !isWordCharacter(text[index - 1])) {
          state.recoveryRequested = true;
        }
        state.stringQuotes = null;
      }
    }
    return { consumed: true, skipNext: false };
  }
  if (ch === '"') {
    // Valid JSON may contain literal smart quotes inside an ASCII-quoted value.
    state.stringQuotes = ASCII_DOUBLE_QUOTES;
    return { consumed: true, skipNext: false };
  }
  // Avoid set lookups for ordinary ASCII characters in large numeric arrays.
  if (allowAlternateQuotes && (ch === "'" || ch === "`" || ch >= "\u0080")) {
    if (DOUBLE_QUOTES.has(ch)) {
      state.stringQuotes = closingQuotesFor(ch);
      state.usedAlternateQuotes = true;
      return { consumed: true, skipNext: false };
    }
    if (SINGLE_QUOTES.has(ch) && !isWordCharacter(text[index - 1])) {
      // Like the repairer, an ASCII `'` only closes with `'`, so backticks and
      // smart apostrophes inside it stay string content.
      state.stringQuotes = closingQuotesFor(ch);
      state.usedAlternateQuotes = true;
      return { consumed: true, skipNext: false };
    }
  }
  // `//` or `/*` glued to a word or colon is prose or a URL (`http://`,
  // `src/*`), not a comment; treating it as one would hide later brackets.
  if (
    ch === "/" &&
    (nextCh === "/" || nextCh === "*") &&
    !COMMENT_GLUE.test(text[index - 1] ?? "")
  ) {
    if (nextCh === "/") state.lineComment = true;
    else state.blockComment = true;
    return { consumed: true, skipNext: true };
  }
  return { consumed: false, skipNext: false };
}

interface BareCandidate {
  text: string;
  start: number;
  end: number;
  /** The cut-off container itself, or a fragment inside it. */
  truncated: boolean;
  /** The cut-off container itself. */
  tail: boolean;
}

function findAllBareJson(text: string, thinkingSpans: readonly JsonSpan[] = []): BareCandidate[] {
  const { spans, openStarts } = findClosedBareJson(text, scanBareJson(text, true));
  const tail = truncatedTail(text, openStarts, spans, thinkingSpans);
  return withTruncatedTail(spans, tail).map((span) => ({
    text: text.slice(span.start, span.end + 1),
    start: span.start,
    end: span.end + 1,
    truncated: tail !== null && span.start >= tail.start,
    tail: span === tail,
  }));
}

/**
 * A container still open at the end of the text, e.g. output cut off by a
 * token limit. Uses the outermost open bracket that looks like the start of
 * JSON data, so a stray `{` or `[` in earlier prose does not swallow the answer.
 */
function truncatedTail(
  text: string,
  openStarts: readonly number[],
  closed: readonly JsonSpan[],
  thinkingSpans: readonly JsonSpan[],
): JsonSpan | null {
  for (const start of openStarts) {
    // An unclosed opener inside a closed `<thinking>...</thinking>` block was
    // abandoned during reasoning, not cut off by a token limit at EOF.
    if (isInsideSpan(start, start + 1, thinkingSpans)) continue;
    if (!looksLikeJsonStart(text, start)) continue;
    // `see [\n{...}\nThanks` is prose around one complete container, not a
    // truncated array: only whitespace or other open brackets precede the
    // first child, and no `,` follows it to continue the container. (A cut
    // right after the first child, `[{...}`, is ambiguous and reads as prose.)
    const child = closed.find((span) => span.start > start);
    if (
      child !== undefined &&
      /^[\s[{]*$/.test(text.slice(start + 1, child.start)) &&
      !text
        .slice(child.end + 1)
        .trimStart()
        .startsWith(",")
    ) {
      continue;
    }
    return { start, end: text.length - 1 };
  }
  return null;
}

/**
 * Whether the bracket at `start` opens JSON data: objects start with a key (a
 * quoted string or an unquoted `key:`) or are empty, arrays start with a value. Nested openers
 * are followed, so `[{o!` or a lone trailing `[{` is rejected.
 */
function looksLikeJsonStart(text: string, start: number): boolean {
  let index = start;
  for (let depth = 0; depth < 64; depth++) {
    const opener = text[index];
    const next = skipWhitespace(text, index + 1);
    const head = text.slice(next, next + 128);
    if (opener === "{") return OBJECT_KEY_START.test(head) && isSingleLineString(text, next);
    if (text[next] !== "[" && text[next] !== "{") {
      return ARRAY_VALUE_START.test(head) && isSingleLineString(text, next);
    }
    index = next;
  }
  return false;
}

/**
 * A quoted value at `start` must close (or the text end) before a newline:
 * JSON strings cannot contain raw newlines, so `['hc\n…` is prose with a
 * stray quote rather than a truncated string. Non-quotes pass trivially.
 */
function isSingleLineString(text: string, start: number): boolean {
  const opening = text[start];
  if (opening === undefined || !(DOUBLE_QUOTES.has(opening) || SINGLE_QUOTES.has(opening))) {
    return true;
  }
  const closing = closingQuotesFor(opening);
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\\") i++;
    else if (ch === "\n" || ch === "\r") return false;
    else if (ch !== undefined && closing.has(ch)) return true;
  }
  return true;
}

const OBJECT_KEY_START = /^(?:["'\u201c\u2018}]|[A-Za-z_$][\w$-]*\s*:)/;
const ARRAY_VALUE_START =
  /^(?:["'\u201c\u2018\]]|-?\d+(?:\.\d*)?(?:[eE][+-]?\d*)?\s*(?:[,\]]|$)|(?:true|false|null)\b|(?:t(?:r(?:ue?)?)?|f(?:a(?:l(?:se?)?)?)?|n(?:u(?:ll?)?)?)$)/;

/** Insert the truncated span ahead of the closed children it contains. */
function withTruncatedTail(spans: JsonSpan[], truncated: JsonSpan | null): JsonSpan[] {
  if (truncated === null) return spans;
  const index = spans.findIndex((span) => span.start > truncated.start);
  return index === -1
    ? [...spans, truncated]
    : [...spans.slice(0, index), truncated, ...spans.slice(index)];
}

/**
 * Closed bare-JSON spans, plus the brackets still open at the end of the text.
 * In recovery mode the open brackets come from the recovery scan, because the
 * primary scan's leftovers are an artifact of the unmatched quote.
 */
function findClosedBareJson(
  text: string,
  primaryScan: ReturnType<typeof scanBareJson>,
): { spans: JsonSpan[]; openStarts: number[] } {
  const primary = outermostSpans(primaryScan.spans);
  if (!primaryScan.needsRecovery) return { spans: primary, openStarts: primaryScan.openStarts };
  // A balanced span can still be prose or a fragment from a lost quote boundary.
  // Protect containers that parse without completing unmatched quotes or brackets.
  // These spans are disjoint, so classification never reparses nested substrings.
  // Classification does not change the raw candidates or the caller's repair mode.
  const protectedSpans = primary.filter((span) =>
    isClosedJsonContainer(text.slice(span.start, span.end + 1)),
  );
  const recoveryScan = scanBareJson(text, false, protectedSpans);
  const recovered = recoveryScan.spans.filter((span) => {
    const first = firstSpanEndingAtOrAfter(protectedSpans, span.start);
    // A recovery opener inside a protected candidate is string content or a
    // child, not an independent candidate. In particular, it cannot escape into prose.
    if (first !== undefined && first.start <= span.start) return false;
    const last = firstSpanEndingAtOrAfter(protectedSpans, span.end);
    // Only a whole enclosing parent may replace a protected child. Partial
    // overlaps must not truncate it or consume a later independent candidate.
    return last === undefined || last.start > span.end || last.end === span.end;
  });
  const selected = outermostSpans([...protectedSpans, ...recovered]);
  // Keep other malformed primary candidates only in uncovered regions; they
  // cannot displace a complete container or resurrect its nested fragments.
  const remaining = primary.filter((span) => {
    const next = firstSpanEndingAtOrAfter(selected, span.start);
    return next === undefined || next.start > span.end;
  });
  return {
    spans: [...selected, ...remaining].sort((a, b) => a.start - b.start),
    openStarts: recoveryScan.openStarts,
  };
}

interface JsonSpan {
  start: number;
  end: number;
}

/** Binary search over disjoint spans in document order. */
function firstSpanEndingAtOrAfter(
  spans: readonly JsonSpan[],
  position: number,
): JsonSpan | undefined {
  let low = 0;
  let high = spans.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (spans[middle]!.end < position) low = middle + 1;
    else high = middle;
  }
  return spans[low];
}

function scanBareJson(
  text: string,
  allowAlternateQuotes: boolean,
  protectedSpans?: readonly JsonSpan[],
): { spans: JsonSpan[]; needsRecovery: boolean; openStarts: number[] } {
  const spans: JsonSpan[] = [];
  const stack: StackFrame[] = [];
  let lastBraceFrameIndex = -1;
  let lastBracketFrameIndex = -1;
  let protectedIndex = 0;
  const scan = resetScanState();
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === undefined) break;
    const protectedSpan = protectedSpans?.[protectedIndex];
    if (protectedSpan?.start === i) {
      protectedIndex++;
      if (scan.stringQuotes === null && !scan.lineComment && !scan.blockComment) {
        // Treat a closed container as an opaque value, including inside a
        // recoverable parent. Its strings cannot spawn false recovery roots.
        // Inside an ASCII string, the enclosing recovery candidate owns the
        // quote state; JSON-shaped text there must remain ordinary string content.
        i = protectedSpan.end;
        continue;
      }
    }
    if (stack.length === 0) {
      if (ch === "{" || ch === "[") {
        const state = pushStackFrame(stack, i, ch === "{" ? "}" : "]", {
          lastBraceFrameIndex,
          lastBracketFrameIndex,
        });
        lastBraceFrameIndex = state.lastBraceFrameIndex;
        lastBracketFrameIndex = state.lastBracketFrameIndex;
        Object.assign(scan, resetScanState());
      }
      continue;
    }

    const r = stepScan(scan, ch, text[i + 1], text, i, allowAlternateQuotes);
    if (r.skipNext) i++;
    if (r.consumed) continue;

    if (ch === "{" || ch === "[") {
      const state = pushStackFrame(stack, i, ch === "{" ? "}" : "]", {
        lastBraceFrameIndex,
        lastBracketFrameIndex,
      });
      lastBraceFrameIndex = state.lastBraceFrameIndex;
      lastBracketFrameIndex = state.lastBracketFrameIndex;
      continue;
    }
    if (ch === "}" || ch === "]") {
      const matchingIndex = ch === "}" ? lastBraceFrameIndex : lastBracketFrameIndex;
      if (matchingIndex === -1) {
        if (scan.usedAlternateQuotes) scan.recoveryRequested = true;
        stack.length = 0;
        lastBraceFrameIndex = -1;
        lastBracketFrameIndex = -1;
        Object.assign(scan, resetScanState());
        continue;
      }
      const span = stack[matchingIndex];
      if (span !== undefined) spans.push({ start: span.start, end: i });
      stack.length = matchingIndex;
      lastBraceFrameIndex = span?.prevBraceFrameIndex ?? -1;
      lastBracketFrameIndex = span?.prevBracketFrameIndex ?? -1;
      if (stack.length === 0) {
        Object.assign(scan, resetScanState());
      }
    }
  }
  return {
    spans,
    openStarts: stack.map((frame) => frame.start),
    needsRecovery:
      scan.usedAlternateQuotes === true && (stack.length > 0 || scan.recoveryRequested === true),
  };
}

/**
 * Index of the bracket closing the container at `start`, or null if it never
 * closes. With `stopAt`, a match outside strings and comments ends the search
 * early: a closing tag there cannot be part of the JSON value, and stopping
 * keeps many unbalanced tag bodies from each scanning to the end of the text.
 */
function findBalancedEnd(text: string, start: number, stopAt?: RegExp): number | null {
  const open = text[start];
  if (open !== "{" && open !== "[") return null;
  const stack: StackFrame[] = [];
  let lastBraceFrameIndex = -1;
  let lastBracketFrameIndex = -1;
  let state = pushStackFrame(stack, start, open === "{" ? "}" : "]", {
    lastBraceFrameIndex,
    lastBracketFrameIndex,
  });
  lastBraceFrameIndex = state.lastBraceFrameIndex;
  lastBracketFrameIndex = state.lastBracketFrameIndex;
  const scan = resetScanState();
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === undefined) break;
    const r = stepScan(scan, ch, text[i + 1], text, i);
    if (r.skipNext) i++;
    if (r.consumed) continue;

    if (ch === "{" || ch === "[") {
      state = pushStackFrame(stack, i, ch === "{" ? "}" : "]", {
        lastBraceFrameIndex,
        lastBracketFrameIndex,
      });
      lastBraceFrameIndex = state.lastBraceFrameIndex;
      lastBracketFrameIndex = state.lastBracketFrameIndex;
    } else if (ch === "}" || ch === "]") {
      const matchingIndex = ch === "}" ? lastBraceFrameIndex : lastBracketFrameIndex;
      if (matchingIndex === -1) continue;
      const frame = stack[matchingIndex];
      stack.length = matchingIndex;
      lastBraceFrameIndex = frame?.prevBraceFrameIndex ?? -1;
      lastBracketFrameIndex = frame?.prevBracketFrameIndex ?? -1;
      if (stack.length === 0) return i;
    } else if (ch === "<" && stopAt !== undefined) {
      stopAt.lastIndex = i;
      if (stopAt.test(text)) return null;
    }
  }
  return null;
}

interface StackFrame {
  start: number;
  prevBraceFrameIndex: number;
  prevBracketFrameIndex: number;
}

function pushStackFrame(
  stack: StackFrame[],
  start: number,
  expected: "}" | "]",
  state: { lastBraceFrameIndex: number; lastBracketFrameIndex: number },
): { lastBraceFrameIndex: number; lastBracketFrameIndex: number } {
  const nextIndex = stack.length;
  stack.push({
    start,
    prevBraceFrameIndex: state.lastBraceFrameIndex,
    prevBracketFrameIndex: state.lastBracketFrameIndex,
  });
  if (expected === "}") {
    return { lastBraceFrameIndex: nextIndex, lastBracketFrameIndex: state.lastBracketFrameIndex };
  }
  return { lastBraceFrameIndex: state.lastBraceFrameIndex, lastBracketFrameIndex: nextIndex };
}

function outermostSpans<T extends { start: number; end: number }>(spans: T[]): T[] {
  const out: T[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const previous = out.at(-1);
    if (previous !== undefined && previous.start <= span.start && span.end <= previous.end) {
      continue;
    }
    out.push(span);
  }
  return out;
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
