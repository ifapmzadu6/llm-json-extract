import {
  ASCII_DOUBLE_QUOTES,
  closingQuotesFor,
  DOUBLE_QUOTES,
  isSingleQuoteFamily,
  isWordCharacter,
  SINGLE_QUOTES,
} from "./quotes.js";
import { isClosedJsonContainer, isWordApostrophe } from "./repair.js";

export interface JsonSpan {
  start: number;
  end: number;
}

export interface BareCandidate {
  text: string;
  start: number;
  end: number;
  /** The cut-off container itself, or a fragment inside it. */
  truncated: boolean;
  /** The cut-off container itself. */
  tail: boolean;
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
const JSON_NUMBER_TOKEN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const COMMENT_GLUE = /[\p{L}_:]/u;
const OBJECT_KEY_START =
  /^(?:["'\u201c\u2018}]|(?:&(?:quot|apos);|&#(?:34|39|[xX](?:22|27));)|(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])["']|[\p{L}_$][\p{L}\p{N}_$-]*\s*:)/u;
const ARRAY_VALUE_START =
  /^(?:["'\u201c\u2018\]]|(?:&(?:quot|apos);|&#(?:34|39|[xX](?:22|27));)|(?:[rRbBuUfF]|[rR][bBfF]|[bBfF][rR])["']|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d*)?\s*(?:[,\]]|$)|(?:true|false|null|True|False|None|undefined)\b|(?:t(?:r(?:ue?)?)?|f(?:a(?:l(?:se?)?)?)?|n(?:u(?:ll?)?)?|T(?:r(?:ue?)?)?|F(?:a(?:l(?:se?)?)?)?|N(?:o(?:ne?)?)?)$)/;

export function skipWhitespace(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== undefined && (/\s/.test(ch) || ch === "\u180e" || ch === "\u200b")) {
      i++;
    } else {
      break;
    }
  }
  return i;
}

function isHashCommentAfter(ch: string | undefined): boolean {
  return ch === undefined || ch === " " || ch === "\t" || ch === "\n" || ch === "\r";
}

function isHashCommentBefore(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "{" ||
    ch === "[" ||
    ch === "," ||
    ch === "("
  );
}

export function skipWhitespaceAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    i = skipWhitespace(text, i);
    if (text[i] === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      if (nl === -1) return text.length;
      i = nl + 1;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) return text.length;
      i = close + 2;
      continue;
    }
    if (text[i] === "#" && isHashCommentAfter(text[i + 1])) {
      const nl = text.indexOf("\n", i + 1);
      if (nl === -1) return text.length;
      i = nl + 1;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Skip leading whitespace, `//` or `/* *\/` comments, and an optional opening
 * Markdown fence line (` ```json ` / ` ~~~json `) before a JSON value.
 */
export function skipLeadingJsonPreamble(text: string, start: number): number {
  let i = skipWhitespaceAndComments(text, start);
  if (text.startsWith("```", i) || text.startsWith("~~~", i)) {
    const newline = text.indexOf("\n", i);
    if (newline === -1) return text.length;
    i = skipWhitespaceAndComments(text, newline + 1);
  }
  return i;
}

/**
 * Whether an unclosed body holds JSON that stops mid-value (ignoring leading
 * whitespace, comments, or leading prose before a single cut-off container).
 */
export function isCutOffJsonBody(body: string): boolean {
  const start = skipLeadingJsonPreamble(body, 0);
  const first = body[start];
  if (first === "{" || first === "[") {
    return looksLikeJsonStart(body, start) && findBalancedEnd(body, start) === null;
  }
  if (first === '"') return findJsonStringEnd(body, start) === null;
  if (
    !body.includes("```") &&
    !body.includes("~~~") &&
    (body.includes("{") || body.includes("["))
  ) {
    const bare = findAllBareJson(body);
    return bare.some((b) => b.tail && !isBracketedProse(b.text));
  }
  return false;
}

export function findJsonStringEnd(text: string, start: number): number | null {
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

function isDataIndicatorChar(ch: string): boolean {
  return ch === '"' || ch === "\u201c" || ch === "\u201d" || ch === ":" || ch === "{" || ch === "[";
}

function isSingleQuoteOpener(ch: string): boolean {
  return ch === "'" || ch === "`" || ch === "\u00b4" || ch === "\u2018" || ch === "\u2019";
}

function pythonStringPrefixLength(text: string, index: number, quote: "'" | '"' | "any"): number {
  const first = text[index];
  if (first === undefined) return 0;
  const c1 = first.toLowerCase();
  const second = text[index + 1];
  const matchesQuote = (ch: string | undefined): boolean =>
    quote === "any" ? ch === '"' || ch === "'" : ch === quote;
  if ((c1 === "r" || c1 === "b" || c1 === "u" || c1 === "f") && matchesQuote(second)) {
    return 1;
  }
  if (second !== undefined && matchesQuote(text[index + 2])) {
    const pair = c1 + second.toLowerCase();
    if (pair === "rb" || pair === "br" || pair === "rf" || pair === "fr") {
      return 2;
    }
  }
  return 0;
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
export function isBracketedProse(candidate: string): boolean {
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
    if (atItemStart) {
      const prefixLen = pythonStringPrefixLength(candidate, i, "'");
      if (prefixLen > 0) {
        const closeQuote = candidate.indexOf("'", i + prefixLen + 1);
        if (closeQuote !== -1 && closeQuote < end) return false;
      }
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

/**
 * Whether a closed `[...]` candidate at `[start, end)` is the label of a
 * Markdown link `[text](url)` or image `![alt](url)`. Such spans can contain
 * colons or quotes (e.g. `[Note: important](https://...)` or `[say "hi"](...)`)
 * and would otherwise outrank real JSON that follows them.
 */
export function isMarkdownLink(text: string, start: number, end: number): boolean {
  if (text[start] !== "[" || text[end - 1] !== "]" || text[end] !== "(") return false;
  const limit = Math.min(text.length, end + 2048);
  let depth = 1;
  for (let i = end + 1; i < limit; i++) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return false;
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return true;
    }
  }
  return false;
}

/** The complete container a body starts with, if trailing text follows it. */
export function leadingContainer(body: string): string | null {
  const trimmed = body.trim();
  if (trimmed[0] !== "{" && trimmed[0] !== "[") return null;
  const end = findBalancedEnd(trimmed, 0);
  if (end === null || end === trimmed.length - 1) return null;
  return trimmed.slice(0, end + 1);
}

interface ScanState {
  stringQuotes: ReadonlySet<string> | null;
  tripleQuote: '"' | "'" | null;
  escaped: boolean;
  lineComment: boolean;
  blockComment: boolean;
  // Omitted from resets so the whole scan remembers whether recovery is needed.
  usedAlternateQuotes?: boolean;
  recoveryRequested?: boolean;
  // Monotonic per-line failure bounds to keep regex scanning strictly O(n).
  noRegexSlashUntil?: number;
  noRegexClassCloseUntil?: number;
}

function resetScanState(): ScanState {
  return {
    stringQuotes: null,
    tripleQuote: null,
    escaped: false,
    lineComment: false,
    blockComment: false,
  };
}

function isRegexValuePreceder(text: string, slashIndex: number): boolean {
  for (let i = slashIndex - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === undefined) return false;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") continue;
    return ch === ":" || ch === "[" || ch === "," || ch === "(";
  }
  return false;
}

/**
 * Scan a JS regex literal `/pattern/flags` starting at `slashIndex`, returning
 * the index of its last character, or `-1` if it is not a regex literal (for
 * example an unquoted Unix path like `/usr/local/bin`). Uses per-line bounds on
 * `state` so adversarial inputs such as `:/[`.repeat(20_000) stay strictly O(n).
 */
function scanRegexLiteralEnd(text: string, slashIndex: number, state: ScanState): number {
  if (!isRegexValuePreceder(text, slashIndex)) return -1;
  if (state.noRegexSlashUntil !== undefined && slashIndex < state.noRegexSlashUntil) return -1;
  let cursor = slashIndex + 1;
  let escaped = false;
  let inCharClass = false;
  let closed = false;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === "\n" || ch === "\r") {
      if (inCharClass) state.noRegexClassCloseUntil = cursor;
      else state.noRegexSlashUntil = cursor;
      return -1;
    }
    cursor++;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "[") {
      if (state.noRegexClassCloseUntil !== undefined && cursor <= state.noRegexClassCloseUntil) {
        return -1;
      }
      inCharClass = true;
      continue;
    }
    if (ch === "]") {
      inCharClass = false;
      continue;
    }
    if (ch === "/" && !inCharClass) {
      closed = true;
      break;
    }
  }
  if (!closed) {
    if (inCharClass) state.noRegexClassCloseUntil = text.length;
    else state.noRegexSlashUntil = text.length;
    return -1;
  }
  while (cursor < text.length && "dgimsuvy".includes(text[cursor]!)) cursor++;
  const next = text[cursor];
  if (next !== undefined && !/\s/.test(next) && !",}])".includes(next)) {
    return -1;
  }
  return cursor - 1;
}

/**
 * Advance the shared string/escape/comment state machine by one character.
 * Used by both `scanBareJson` and `findBalancedEnd` to decide whether a
 * character is consumed by string/escape/comment bookkeeping (and must be
 * ignored by brace tracking).
 *
 * Returns:
 *   consumed — true if the char was handled here; brace logic must skip it.
 *   skip     — extra characters consumed by multi-char tokens (`//`, `/*`,
 *              `*\/`, `"""`, `'''`); the caller should advance `i` by `skip`.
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
  skip: number;
} {
  if (state.escaped) {
    state.escaped = false;
    return { consumed: true, skip: 0 };
  }
  if (state.lineComment) {
    if (ch === "\n" || ch === "\r") state.lineComment = false;
    return { consumed: true, skip: 0 };
  }
  if (state.blockComment) {
    if (ch === "*" && nextCh === "/") {
      state.blockComment = false;
      return { consumed: true, skip: 1 };
    }
    return { consumed: true, skip: 0 };
  }
  if (state.tripleQuote !== null) {
    if (ch === "\\") {
      state.escaped = true;
      return { consumed: true, skip: 0 };
    }
    if (ch === state.tripleQuote && nextCh === state.tripleQuote && text[index + 2] === ch) {
      // Handle 4+ trailing quotes (e.g. `"""say "hi""""`) by consuming one literal quote first.
      if (text[index + 3] === ch) return { consumed: true, skip: 0 };
      state.tripleQuote = null;
      return { consumed: true, skip: 2 };
    }
    return { consumed: true, skip: 0 };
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
    return { consumed: true, skip: 0 };
  }
  if (ch === '"') {
    if (allowAlternateQuotes && nextCh === '"' && text[index + 2] === '"') {
      const after = text[index + 3];
      if (after !== undefined && !":,}]".includes(after)) {
        state.tripleQuote = '"';
        state.usedAlternateQuotes = true;
        return { consumed: true, skip: 2 };
      }
    }
    // Valid JSON may contain literal smart quotes inside an ASCII-quoted value.
    state.stringQuotes = ASCII_DOUBLE_QUOTES;
    return { consumed: true, skip: 0 };
  }
  // Avoid set lookups for ordinary ASCII characters in large numeric arrays.
  if (allowAlternateQuotes && (ch === "'" || ch === "`" || ch >= "\u0080")) {
    if (DOUBLE_QUOTES.has(ch)) {
      state.stringQuotes = closingQuotesFor(ch);
      state.usedAlternateQuotes = true;
      return { consumed: true, skip: 0 };
    }
    if (SINGLE_QUOTES.has(ch) && !isWordCharacter(text[index - 1])) {
      if (ch === "'" && nextCh === "'" && text[index + 2] === "'") {
        const after = text[index + 3];
        if (after !== undefined && !":,}]".includes(after)) {
          state.tripleQuote = "'";
          state.usedAlternateQuotes = true;
          return { consumed: true, skip: 2 };
        }
      }
      // Like the repairer, an ASCII `'` only closes with `'`, so backticks and
      // smart apostrophes inside it stay string content.
      state.stringQuotes = closingQuotesFor(ch);
      state.usedAlternateQuotes = true;
      return { consumed: true, skip: 0 };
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
    return { consumed: true, skip: 1 };
  }
  // Python-style `# comment` inside a container (requires whitespace after `#`
  // and whitespace/structural char before `#`, so `#ff0000` and `C# 12` stay intact).
  if (ch === "#" && isHashCommentAfter(nextCh) && isHashCommentBefore(text[index - 1])) {
    state.lineComment = true;
    return { consumed: true, skip: 0 };
  }
  // Skip JS regex literals (e.g. `{"re": /}/g, "q": /['"]/g}`) so brackets or
  // quotes inside the pattern cannot corrupt container balancing.
  if (ch === "/" && nextCh !== "/" && nextCh !== "*") {
    const regexEnd = scanRegexLiteralEnd(text, index, state);
    if (regexEnd !== -1) {
      return { consumed: true, skip: regexEnd - index };
    }
  }
  return { consumed: false, skip: 0 };
}

export function findAllBareJson(text: string): BareCandidate[] {
  const { spans, openStarts } = findClosedBareJson(text, scanBareJson(text, true));
  const tail = truncatedTail(text, openStarts, spans);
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
function isOnlyWhitespaceOrOpenBrackets(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const ch = text[i]!;
    if (ch !== "[" && ch !== "{" && !/\s/.test(ch)) return false;
  }
  return true;
}

function truncatedTail(
  text: string,
  openStarts: readonly number[],
  closed: readonly JsonSpan[],
): JsonSpan | null {
  let childIdx = 0;
  let cachedCommaChildIdx = -1;
  let cachedChildFollowedByComma = false;
  for (const start of openStarts) {
    if (!looksLikeJsonStart(text, start)) continue;
    // `see [\n{...}\nThanks` is prose around one complete container, not a
    // truncated array: only whitespace or other open brackets precede the
    // first child, and no `,` follows it to continue the container. (A cut
    // right after the first child, `[{...}`, is ambiguous and reads as prose.)
    while (childIdx < closed.length && closed[childIdx]!.start <= start) childIdx++;
    const child = closed[childIdx];
    if (child !== undefined && isOnlyWhitespaceOrOpenBrackets(text, start + 1, child.start)) {
      if (cachedCommaChildIdx !== childIdx) {
        cachedCommaChildIdx = childIdx;
        cachedChildFollowedByComma = text[skipWhitespace(text, child.end + 1)] === ",";
      }
      if (!cachedChildFollowedByComma) continue;
    }
    return { start, end: text.length - 1 };
  }
  return null;
}

/**
 * Whether the bracket at `start` opens JSON data: objects start with a key (a
 * quoted string or an unquoted `key:`) or are empty, arrays start with a value.
 * Nested openers are followed, so `[{o!` or a lone trailing `[{` is rejected.
 */
export function looksLikeJsonStart(text: string, start: number): boolean {
  let index = start;
  for (let depth = 0; depth < 64; depth++) {
    const opener = text[index];
    const next = skipWhitespaceAndComments(text, index + 1);
    const head = text.slice(next, next + 128);
    const quoteIndex = next + pythonStringPrefixLength(text, next, "any");
    if (opener === "{") return OBJECT_KEY_START.test(head) && isSingleLineString(text, quoteIndex);
    if (text[next] !== "[" && text[next] !== "{") {
      return ARRAY_VALUE_START.test(head) && isSingleLineString(text, quoteIndex);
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
export function findClosedBareJson(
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

/** Binary search over disjoint spans in document order. */
export function firstSpanEndingAtOrAfter(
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

export function scanBareJson(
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
      if (
        scan.stringQuotes === null &&
        scan.tripleQuote === null &&
        !scan.lineComment &&
        !scan.blockComment
      ) {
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
    if (r.skip > 0) i += r.skip;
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
export function findBalancedEnd(text: string, start: number, stopAt?: RegExp): number | null {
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
    if (r.skip > 0) i += r.skip;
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

export function outermostSpans<T extends { start: number; end: number }>(spans: T[]): T[] {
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
