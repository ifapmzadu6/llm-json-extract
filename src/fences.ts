import { isCutOffJsonBody, skipWhitespace } from "./bare.js";

const JSON_FENCE_LANGS: ReadonlySet<string> = new Set([
  "json",
  "jsonc",
  "json5",
  "jsonl",
  "ndjson",
]);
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

function matchTrailingJsonLang(text: string, from: number, lineEnd: number): string | null {
  let i = from;
  const maxWordEnd = Math.min(lineEnd, from + 7);
  while (i < maxWordEnd) {
    const c = text.charCodeAt(i);
    const isAlnum = (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (!isAlnum) break;
    i++;
  }
  if (i === from) return null;
  const lang = text.slice(from, i).toLowerCase();
  if (!JSON_FENCE_LANGS.has(lang)) return null;
  while (i < lineEnd && (text[i] === " " || text[i] === "\t")) i++;
  return i === lineEnd ? lang : null;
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
  let nextTick = text.indexOf("```", 0);
  let nextTilde = text.indexOf("~~~", 0);
  if (nextTick === -1 && nextTilde === -1) return [];

  const nextOpenerOnLine = (
    from: number,
    lineEnd: number,
  ): { start: number; char: "`" | "~" } | null => {
    if (nextTick !== -1 && nextTick < from) nextTick = text.indexOf("```", from);
    if (nextTilde !== -1 && nextTilde < from) nextTilde = text.indexOf("~~~", from);
    const validTick = nextTick !== -1 && nextTick < lineEnd ? nextTick : -1;
    const validTilde = nextTilde !== -1 && nextTilde < lineEnd ? nextTilde : -1;
    if (validTick === -1 && validTilde === -1) return null;
    if (validTilde === -1 || (validTick !== -1 && validTick < validTilde)) {
      return { start: validTick, char: "`" };
    }
    return { start: validTilde, char: "~" };
  };

  // Find the first closing run of `fenceLen` `fenceChar`s within `[from, lineEnd)`
  // while keeping the monotonic `nextTick`/`nextTilde` cursors up to date.
  const findCloseOnLine = (
    from: number,
    lineEnd: number,
    fenceChar: "`" | "~",
    fenceLen: number,
  ): number => {
    const triple = fenceChar === "`" ? "```" : "~~~";
    let cursor = fenceChar === "`" ? nextTick : nextTilde;
    const closingRun = fenceLen === 3 ? triple : fenceChar.repeat(fenceLen);
    let searchFrom = from;
    while (searchFrom < lineEnd) {
      if (cursor !== -1 && cursor < searchFrom) cursor = text.indexOf(triple, searchFrom);
      if (cursor === -1 || cursor >= lineEnd) break;
      if (fenceLen === 3 || (cursor + fenceLen <= lineEnd && text.startsWith(closingRun, cursor))) {
        if (fenceChar === "`") nextTick = cursor;
        else nextTilde = cursor;
        return cursor;
      }
      // Skip past this shorter run of `fenceChar`s.
      let skip = cursor + 3;
      while (skip < lineEnd && text[skip] === fenceChar) skip++;
      searchFrom = skip;
    }
    if (fenceChar === "`") nextTick = cursor;
    else nextTilde = cursor;
    return -1;
  };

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

    // Fast path: skip lines that contain no cached fence marker.
    const hasMarkerOnLine =
      (nextTick !== -1 && nextTick < lineEnd) || (nextTilde !== -1 && nextTilde < lineEnd);
    if (!hasMarkerOnLine) {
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
      const opener = nextOpenerOnLine(pos, lineEnd);
      if (opener === null) break;
      const runStart = opener.start;
      const fenceChar = opener.char;
      let runEnd = runStart + 3;
      while (runEnd < lineEnd && text[runEnd] === fenceChar) runEnd++;
      const fenceLen = runEnd - runStart;

      // Only inspect the first 8 chars for an inline JSON prefix to avoid slicing
      // the full remainder of very long lines on repeated markers.
      const prefixSample = text.slice(runEnd, Math.min(lineEnd, runEnd + 8));
      const inlineJson = INLINE_JSON_FENCE_PREFIX.exec(prefixSample);
      if (inlineJson !== null) {
        const bodyStart = runEnd + inlineJson[0].length;
        const closeIdx = findCloseOnLine(bodyStart, lineEnd, fenceChar, fenceLen);
        if (closeIdx !== -1) {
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
        if (hasNextLine && runStart === firstNonSpace) {
          const rest = text.slice(runEnd, lineEnd);
          if (!(fenceChar === "`" && rest.includes("`"))) {
            const langMatch = INFO_STRING_LANG.exec(rest);
            openFence = {
              lang: (langMatch?.[1] ?? "").toLowerCase(),
              fenceChar,
              fenceLen,
              openStart: runStart,
              bodyStart: nextLineStart,
            };
          }
        }
        break;
      }

      if (runEnd < lineEnd && (text[runEnd] === " " || text[runEnd] === "\t")) {
        const closeIdx = findCloseOnLine(runEnd + 1, lineEnd, fenceChar, fenceLen);
        if (closeIdx !== -1) {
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
        // CommonMark allows spaces/tabs between the opening fence and info string
        // (e.g. ` ``` json ` or ` ``` python `). Mid-line openers also accept an
        // explicit JSON-family language tag (`Here: ``` json\n`).
        if (hasNextLine) {
          if (runStart === firstNonSpace) {
            const rest = text.slice(runEnd, lineEnd);
            if (!(fenceChar === "`" && rest.includes("`"))) {
              const trimmedInfo = rest.trimStart();
              const langMatch = INFO_STRING_LANG.exec(trimmedInfo);
              if (langMatch !== null) {
                openFence = {
                  lang: (langMatch[1] ?? "").toLowerCase(),
                  fenceChar,
                  fenceLen,
                  openStart: runStart,
                  bodyStart: nextLineStart,
                };
              }
            }
          } else {
            let langStart = runEnd;
            while (langStart < lineEnd && (text[langStart] === " " || text[langStart] === "\t")) {
              langStart++;
            }
            const lang = matchTrailingJsonLang(text, langStart, lineEnd);
            if (lang !== null) {
              openFence = {
                lang,
                fenceChar,
                fenceLen,
                openStart: runStart,
                bodyStart: nextLineStart,
              };
            }
          }
        }
        break;
      }

      if (hasNextLine) {
        if (runStart === firstNonSpace) {
          const rest = text.slice(runEnd, lineEnd);
          if (!(fenceChar === "`" && rest.includes("`"))) {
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
          }
        } else {
          const lang = matchTrailingJsonLang(text, runEnd, lineEnd);
          if (lang !== null) {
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
        truncated: isCutOffJsonBody(body),
        start: openFence.openStart,
        end: text.length,
      });
    } else if (openFence.lang === "") {
      const truncated = isCutOffJsonBody(body);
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
