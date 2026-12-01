import {
  findAllBareJson,
  findBalancedEnd,
  findJsonStringEnd,
  isBracketedProse,
  isCutOffJsonBody,
  type JsonSpan,
  outermostSpans,
  skipLeadingJsonPreamble,
} from "./bare.js";
import { findAllCodeFences } from "./fences.js";
import { isWordCharacter } from "./quotes.js";

const THINKING_TAGS: readonly string[] = [
  "think",
  "thinking",
  "reasoning",
  "thought",
  "scratchpad",
];

export interface TagMatch {
  body: string;
  /** Whether a real closing `</tag>` was matched (vs running to EOF). */
  closed: boolean;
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
        out.push({
          body,
          closed: false,
          truncated: isCutOffBody(body),
          start: last.index,
          end: text.length,
        });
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
              closed: true,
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
        closed: true,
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

function isQuotedTagMention(text: string, start: number, end: number): boolean {
  const prev = text[start - 1];
  const next = text[end];
  return (
    (prev === '"' && next === '"') ||
    (prev === "'" && next === "'") ||
    (prev === "`" && next === "`")
  );
}

function isAtLineStart(text: string, index: number): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const ch = text[i];
    if (ch === "\n" || ch === "\r") return true;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/**
 * Find closed reasoning/thinking tag spans (`<think>`, `<thinking>`,
 * `<reasoning>`, `<thought>`, `<scratchpad>`), excluding any tag the caller
 * explicitly asked to extract from. Uses a stack so nested blocks stay grouped
 * while unclosed prose mentions (`I will <think> about it.`), literal tag text
 * inside quoted strings (`{"tag": "<think>...</think>"}`), and quoted tag
 * mentions (`"<thinking>"` / `"</thinking>"`) are ignored. Also recognizes a
 * lone closing tag (e.g. `...\n</think>\n{...}`) emitted when a chat template
 * prefilled the opening `<think>` tag in the prompt.
 */
export function findThinkingSpans(text: string, excludedTags: readonly string[]): JsonSpan[] {
  if (!text.includes("<")) return [];
  const excluded = new Set(excludedTags.map((t) => t.trim().toLowerCase()));
  const spans: JsonSpan[] = [];
  for (const tag of THINKING_TAGS) {
    if (excluded.has(tag)) continue;
    const tagRe = new RegExp(`<(?:(${tag})(?:\\s[^<>]*)?|/(${tag})\\s*)>`, "gi");
    const tokens: {
      start: number;
      end: number;
      isOpen: boolean;
      quoted: boolean;
      inQuotes: boolean;
      atLineStart: boolean;
    }[] = [];
    let lastCloseStart = -1;
    // Monotonic single-line quote tracker so checking whether a tag sits
    // inside a JSON/Python string literal stays strictly O(n).
    let quoteCursor = 0;
    let activeQuote: '"' | "'" | null = null;
    let quoteEscaped = false;
    const isInsideQuotesAt = (target: number): boolean => {
      for (; quoteCursor < target; quoteCursor++) {
        const ch = text[quoteCursor];
        if (ch === "\n" || ch === "\r") {
          activeQuote = null;
          quoteEscaped = false;
          continue;
        }
        if (quoteEscaped) {
          quoteEscaped = false;
          continue;
        }
        if (activeQuote !== null) {
          if (ch === "\\") {
            quoteEscaped = true;
            continue;
          }
          if (ch === activeQuote) {
            if (
              activeQuote === "'" &&
              isWordCharacter(text[quoteCursor - 1]) &&
              isWordCharacter(text[quoteCursor + 1])
            ) {
              continue;
            }
            activeQuote = null;
          }
          continue;
        }
        if (ch === '"') activeQuote = '"';
        else if (ch === "'" && !isWordCharacter(text[quoteCursor - 1])) activeQuote = "'";
      }
      return activeQuote !== null;
    };

    for (let m = tagRe.exec(text); m !== null; m = tagRe.exec(text)) {
      const start = m.index;
      const end = start + m[0].length;
      const inQuotes = isInsideQuotesAt(start);
      if (m[1] !== undefined) {
        if (!m[0].endsWith("/>") && !inQuotes && !isQuotedTagMention(text, start, end)) {
          tokens.push({
            start,
            end,
            isOpen: true,
            quoted: false,
            inQuotes: false,
            atLineStart: isAtLineStart(text, start),
          });
        }
      } else {
        lastCloseStart = start;
        tokens.push({
          start,
          end,
          isOpen: false,
          quoted: isQuotedTagMention(text, start, end),
          inQuotes,
          atLineStart: isAtLineStart(text, start),
        });
      }
    }
    let remainingCloses = 0;
    for (const token of tokens) {
      if (!token.isOpen && (!token.quoted || token.start === lastCloseStart)) {
        remainingCloses++;
      }
    }
    const stack: { start: number; atLineStart: boolean }[] = [];
    let lineStartCount = 0;
    let sawSpanForTag = false;
    for (const token of tokens) {
      if (token.isOpen) {
        stack.push({ start: token.start, atLineStart: token.atLineStart });
        if (token.atLineStart) lineStartCount++;
        continue;
      }
      if (token.quoted && token.start < lastCloseStart) continue;
      remainingCloses--;
      if (stack.length > 0) {
        // When more openers are stacked than closing tags remain, discard
        // stray mid-line prose mentions (`I should <think> harder`) so the
        // enclosing line-start `<think>` block stays intact.
        while (
          stack.length > remainingCloses + 1 &&
          lineStartCount > 0 &&
          !stack[stack.length - 1]!.atLineStart
        ) {
          stack.pop();
        }
        const open = stack.pop()!;
        if (open.atLineStart) lineStartCount--;
        spans.push({ start: open.start, end: token.end });
        sawSpanForTag = true;
      } else if (!sawSpanForTag && !token.quoted && !token.inQuotes) {
        // Prompt-prefilled reasoning block (e.g. DeepSeek-R1 / QwQ templates
        // that inject `<think>\n` before generation so only `</think>` appears).
        spans.push({ start: 0, end: token.end });
        sawSpanForTag = true;
      }
    }
  }
  return spans.length > 0 ? outermostSpans(spans) : spans;
}

/**
 * Whether an unclosed tag body holds JSON that stops mid-value, as opposed to
 * complete JSON whose closing tag was consumed by a stop sequence.
 */
export function isCutOffBody(body: string): boolean {
  if (isCutOffJsonBody(body)) return true;
  if (body.includes("```") || body.includes("~~~")) {
    const fences = findAllCodeFences(body);
    if (fences.some((f) => f.truncated)) return true;
    if (fences.length === 0 && (body.includes("{") || body.includes("["))) {
      return findAllBareJson(body).some((b) => b.tail && !isBracketedProse(b.text));
    }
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
