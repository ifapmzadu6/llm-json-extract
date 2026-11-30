import {
  findAllBareJson,
  findBalancedEnd,
  findJsonStringEnd,
  isBracketedProse,
  type JsonSpan,
  looksLikeJsonStart,
  outermostSpans,
  skipWhitespace,
} from "./bare.js";

const THINKING_TAGS: readonly string[] = [
  "think",
  "thinking",
  "reasoning",
  "thought",
  "scratchpad",
];

export interface TagMatch {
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

export function findAllTagMatches(text: string, tags: readonly string[]): TagMatch[] {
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
 * explicitly asked to extract from. Uses a stack so nested blocks stay grouped
 * while unclosed prose mentions (`I will <think> about it.`) are ignored.
 */
export function findThinkingSpans(text: string, excludedTags: readonly string[]): JsonSpan[] {
  if (!text.includes("<")) return [];
  const excluded = new Set(excludedTags.map((t) => t.trim().toLowerCase()));
  const spans: JsonSpan[] = [];
  for (const tag of THINKING_TAGS) {
    if (excluded.has(tag)) continue;
    const tagRe = new RegExp(`<(?:(${tag})(?:\\s[^<>]*)?|/(${tag})\\s*)>`, "gi");
    const stack: number[] = [];
    for (let m = tagRe.exec(text); m !== null; m = tagRe.exec(text)) {
      if (m[1] !== undefined) {
        if (!m[0].endsWith("/>")) stack.push(m.index);
      } else if (stack.length > 0) {
        const start = stack.pop()!;
        spans.push({ start, end: m.index + m[0].length });
      }
    }
  }
  return spans.length > 0 ? outermostSpans(spans) : spans;
}

/**
 * Skip leading whitespace, `//` or `/* *\/` comments, and an optional opening
 * Markdown fence line (` ```json ` / ` ~~~json `) before a JSON value.
 */
function skipLeadingJsonPreamble(text: string, start: number): number {
  let i = skipWhitespaceAndComments(text, start);
  if (text.startsWith("```", i) || text.startsWith("~~~", i)) {
    const newline = text.indexOf("\n", i);
    if (newline === -1) return text.length;
    i = skipWhitespaceAndComments(text, newline + 1);
  }
  return i;
}

function skipWhitespaceAndComments(text: string, start: number): number {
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
    break;
  }
  return i;
}

/**
 * Whether an unclosed tag or fence body holds JSON that stops mid-value, as
 * opposed to complete JSON whose closing delimiter was consumed by a stop sequence.
 */
export function isCutOffBody(body: string): boolean {
  const start = skipLeadingJsonPreamble(body, 0);
  const first = body[start];
  if (first === "{" || first === "[") {
    return looksLikeJsonStart(body, start) && findBalancedEnd(body, start) === null;
  }
  if (first === '"') return findJsonStringEnd(body, start) === null;
  // Unclosed tag with leading prose before cut-off JSON (e.g.
  // `<result>\nHere is the JSON:\n{"a": [1, 2`), unless a fence or complete
  // container is already present in the body.
  if (
    !body.includes("```") &&
    !body.includes("~~~") &&
    (body.includes("{") || body.includes("["))
  ) {
    const bare = findAllBareJson(body);
    return bare.some((b) => b.tail) && !bare.some((b) => !b.truncated && !isBracketedProse(b.text));
  }
  return false;
}

function findTagClose(
  text: string,
  closeRe: RegExp,
  closeAt: RegExp,
  bodyStart: number,
): { start: number; end: number; contentEnd: number } | null {
  const jsonStart = skipLeadingJsonPreamble(text, bodyStart);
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
