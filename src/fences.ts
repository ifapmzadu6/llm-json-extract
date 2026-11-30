import { skipWhitespace } from "./bare.js";
import { isCutOffBody } from "./tags.js";

const JSON_FENCE_LANGS: ReadonlySet<string> = new Set([
  "json",
  "jsonc",
  "json5",
  "jsonl",
  "ndjson",
]);
const BLOCK_FENCE_INFO = /^([A-Za-z0-9_+-]*)[ \t]*$/;
const INFO_STRING_LANG = /^([A-Za-z0-9_+-]*)(?:$|[ \t:{])/;
const INLINE_JSON_FENCE_PREFIX = /^(?:json(?:c|5|l)?|ndjson)[ \t]/i;

export interface FenceMatch {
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
export function findAllCodeFences(text: string): FenceMatch[] {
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
        // No inline close on this line: if at start of line with no backticks in
        // the info string (e.g. ` ```json title="out.json"`), open a block fence.
        if (
          hasNextLine &&
          runStart === firstNonSpace &&
          !(fenceChar === "`" && rest.includes("`"))
        ) {
          const langMatch = INFO_STRING_LANG.exec(rest);
          openFence = {
            lang: (langMatch?.[1] ?? "").toLowerCase(),
            fenceChar,
            fenceLen,
            openStart: runStart,
            bodyStart: nextLineStart,
          };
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

      if (hasNextLine && !(fenceChar === "`" && rest.includes("`"))) {
        if (runStart === firstNonSpace) {
          const langMatch = INFO_STRING_LANG.exec(rest);
          if (langMatch !== null) {
            openFence = {
              lang: (langMatch[1] ?? "").toLowerCase(),
              fenceChar,
              fenceLen,
              openStart: runStart,
              bodyStart: nextLineStart,
            };
            break;
          }
        } else {
          const infoMatch = BLOCK_FENCE_INFO.exec(rest);
          const lang = (infoMatch?.[1] ?? "").toLowerCase();
          if (infoMatch !== null && JSON_FENCE_LANGS.has(lang)) {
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
