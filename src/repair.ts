import {
  ASCII_BACKTICK_QUOTES,
  ASCII_DOUBLE_QUOTES,
  ASCII_SINGLE_QUOTES,
  closingQuotesFor,
  DOUBLE_QUOTES,
  isWordCharacter,
  SINGLE_QUOTES,
} from "./quotes.js";

const QUOTE_FAMILY_INDEX: ReadonlyMap<ReadonlySet<string>, number> = new Map([
  [ASCII_DOUBLE_QUOTES, 0],
  [ASCII_SINGLE_QUOTES, 1],
  [ASCII_BACKTICK_QUOTES, 2],
  [DOUBLE_QUOTES, 3],
  [SINGLE_QUOTES, 4],
]);
const ESCAPE_CHARACTERS: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["'", "'"],
  ["/", "/"],
  ["\\", "\\"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
]);
const MAX_NESTING_DEPTH = 1024;
const KEYWORDS: ReadonlyArray<readonly [string, string]> = [
  ["false", "false"],
  ["null", "null"],
  ["true", "true"],
  ["False", "false"],
  ["None", "null"],
  ["True", "true"],
  ["undefined", "null"],
];
const NAMED_HTML_ENTITIES: ReadonlyArray<readonly [string, string]> = [
  ["amp", "&"],
  ["apos", "'"],
  ["gt", ">"],
  ["lt", "<"],
  ["quot", '"'],
];

/**
 * Repair the small, predictable set of JSON mistakes commonly emitted by LLMs.
 *
 * This intentionally produces JSON text and lets the native `JSON.parse` create
 * the value. Besides keeping parsing semantics familiar, that avoids evaluating
 * untrusted model output as JavaScript.
 */
export function repairJson(input: string): string {
  return new JsonRepairParser(unwrapMarkdownCodeFence(input)).repair();
}

/** Internal extraction guard: quotes and containers must have complete boundaries. */
export function isClosedJsonContainer(input: string): boolean {
  if (input[0] !== "{" && input[0] !== "[") return false;
  try {
    JSON.parse(input);
    return true;
  } catch {
    try {
      const repaired = new JsonRepairParser(input, true).repair();
      const value: unknown = JSON.parse(repaired);
      return typeof value === "object" && value !== null;
    } catch {
      return false;
    }
  }
}

/** Keep word apostrophes without hiding adjacent values or keys from extraction. */
export function isWordApostrophe(input: string, index: number): boolean {
  const next = index + 1;
  const char = input[next];
  if (!isWordCharacter(input[index - 1]) || !isWordCharacter(char) || isDigit(char)) {
    return false;
  }
  // The repairer accepts an omitted comma before a keyword or an unquoted key.
  for (const [keyword] of KEYWORDS) {
    if (!input.startsWith(keyword, next)) continue;
    const after = input[next + keyword.length];
    if (after === undefined || isWhitespace(after) || ",}]".includes(after)) return false;
  }
  if (isUnicodeWordStart(char)) {
    for (let i = next + 1; i < input.length; i++) {
      const current = input[i];
      if (current === ":") return false;
      if (!isUnicodeWordPart(current) && current !== "-" && !isWhitespace(current)) break;
    }
  }
  return true;
}

class JsonRepairParser {
  private pendingArraySplit = false;
  private parenDepth = 0;
  private depth = 0;
  private exceededNestingDepth = false;
  private lastValueWasUnquoted = false;
  /** Strings closed at end of input rather than by a quote (truncation). */
  private unterminatedStrings = 0;
  private position = 0;
  private significantIndices: Uint32Array | undefined;
  private significantScanWork = 0;
  private closingBoundaryCache: Map<number, boolean> | undefined;
  private boundaryScanWork = 0;
  private closingQuoteSearches: ({ start: number; end: number } | undefined)[] | undefined;

  constructor(
    private readonly input: string,
    private readonly requireCompleteDelimiters = false,
  ) {}

  private enterNesting(): void {
    this.depth++;
    if (this.depth > MAX_NESTING_DEPTH) {
      this.exceededNestingDepth = true;
      throw this.syntaxError("Maximum nesting depth exceeded");
    }
  }

  private missingCloser(closer: string): void {
    if (this.requireCompleteDelimiters) throw this.syntaxError(`Missing closing ${closer}`);
    if (closer === "quote") this.unterminatedStrings++;
  }

  repair(): string {
    this.skipIgnorable(true);
    if (this.atEnd()) throw this.syntaxError("Expected a JSON value");

    const values = [this.parseValue()];
    let separator = this.skipIgnorable(true);
    let sawComma = false;

    // A comma after the root value is either a trailing comma or separates
    // top-level containers (e.g. `{"a": 1}, {"a": 2}`).
    if (this.peek() === ",") {
      const splitArray = this.pendingArraySplit;
      this.pendingArraySplit = false;
      this.position++;
      separator = this.skipIgnorable(true);
      if (this.atEnd()) return values[0]!;
      sawComma = true;

      // jsonrepair 3.15 interprets a doubled comma inside a top-level array
      // as the end of that array followed by more root values.
      if (splitArray) {
        sawComma = false;
        while (!this.atEnd() && this.canStartValueAt(this.position)) {
          values.push(this.parseValue());
          separator = this.skipIgnorable(true);
          if (this.peek() !== ",") break;
          this.pendingArraySplit = false;
          this.position++;
          separator = this.skipIgnorable(true);
        }
      }
    }

    // Retain useful support for newline- or comma-delimited containers while
    // keeping unrelated trailing prose an error. Only containers qualify:
    // otherwise a closing "Hope this helps!" line would silently wrap the
    // answer in an array.
    while (
      !this.atEnd() &&
      (separator.sawNewline || sawComma) &&
      isContainer(values[0]!) &&
      (this.peek() === "{" || this.peek() === "[")
    ) {
      values.push(this.parseValue());
      separator = this.skipIgnorable(true);
      sawComma = this.peek() === ",";
      if (sawComma) {
        this.position++;
        separator = this.skipIgnorable(true);
      }
    }

    // Extra closing brackets are a common streaming/truncation artifact.
    while (this.peek() === "}" || this.peek() === "]") {
      this.position++;
      this.skipIgnorable(true);
    }

    if (!this.atEnd()) {
      throw this.syntaxError(`Unexpected character ${JSON.stringify(this.peek())}`);
    }

    return values.length === 1 ? values[0]! : `[${values.join(",")}]`;
  }

  private parseValue(): string {
    this.skipIgnorable();
    const char = this.peek();
    let result: string | null = null;

    if (char === "{") result = this.parseObject();
    else if (char === "[") result = this.parseArray();
    else if (char === "(") result = this.tryParseParenthesized();

    if (result === null) {
      if (isQuote(char) || this.startsEscapedString() || this.startsHtmlQuotedString()) {
        result = this.parseString();
      } else if (char === "/" && this.peek(1) !== "/" && this.peek(1) !== "*") {
        result = this.tryParseRegularExpression();
      }
    }
    if (result === null) {
      const pythonString = this.tryParsePythonPrefixedStringValue();
      if (pythonString !== null) result = this.parseStringWithInitial(pythonString);
    }
    if (result === null) result = this.tryParseFunctionCall();
    if (result === null) result = this.tryParseKeyword();
    if (result === null) result = this.tryParseNumber();

    if (result !== null) {
      this.lastValueWasUnquoted = false;
      return result;
    }
    const unquoted = this.parseUnquotedValue();
    this.lastValueWasUnquoted = true;
    return unquoted;
  }

  private parseObject(): string {
    this.enterNesting();
    try {
      this.position++;
      const entries: string[] = [];

      while (true) {
        this.skipIgnorable(true);
        while (this.peek() === ",") {
          this.position++;
          this.skipIgnorable(true);
        }

        if (this.peek() === "}") {
          this.position++;
          break;
        }
        // Let the parent consume a mismatched closer; this synthesizes the
        // missing `}` without losing the parent's delimiter.
        if (this.peek() === "]" || this.atEnd()) {
          this.missingCloser("}");
          break;
        }
        if (this.skipEllipsis()) continue;

        const unterminatedBeforeKey = this.unterminatedStrings;
        const key = this.parseObjectKey();
        // A key missing its end quote was cut off, like a key at end of input.
        const truncatedKey = this.unterminatedStrings > unterminatedBeforeKey;
        this.skipIgnorable();
        const hasColon = this.peek() === ":";
        if (hasColon) this.position++;
        this.skipIgnorable();
        const missingColonBeforeKeyword = !hasColon && this.isKeywordAt(this.position);

        let value: string;
        const next = this.peek();
        if (next === undefined || next === "," || next === "}" || next === "]") {
          // A present colon with no value, or a truncated `key:` or `key`, is
          // best represented by null rather than dropping the key entirely.
          if (!hasColon && next !== undefined && !truncatedKey) {
            throw this.syntaxError("Expected ':' after object key");
          }
          value = "null";
        } else if (
          !hasColon &&
          !this.canStartValueAt(this.position) &&
          !this.startsEscapedString()
        ) {
          throw this.syntaxError("Expected ':' after object key");
        } else {
          value = this.parseValue();
        }
        entries.push(`${key}:${value}`);

        this.skipIgnorable(true);
        if (missingColonBeforeKeyword && this.peek() === ",") {
          throw this.syntaxError("Expected ':' after object key");
        }
        if (this.pendingArraySplit) {
          throw this.syntaxError("Unexpected array separator in object value");
        }
        if (this.peek() === ",") {
          this.position++;
          continue;
        }
        if (this.peek() === "}") {
          this.position++;
          break;
        }
        if (this.peek() === "]" || this.atEnd()) {
          this.missingCloser("}");
          break;
        }
        // Otherwise the comma was omitted; the next loop parses the next key.
      }

      return `{${entries.join(",")}}`;
    } finally {
      this.depth--;
    }
  }

  private parseArray(): string {
    this.enterNesting();
    try {
      this.position++;
      const values: string[] = [];

      while (true) {
        this.skipIgnorable(true, true);
        if (values.length === 0 && this.peek() === ",") {
          this.position++;
          this.skipIgnorable(true, true);
          if (this.peek() === ",") {
            const checkpoint = this.position;
            this.position++;
            this.skipIgnorable(true, true);
            if (this.peek() === "]") {
              this.position++;
              break;
            }
            this.position = checkpoint;
            this.pendingArraySplit = true;
            this.missingCloser("]");
            break;
          }
        } else if (values.length > 0 && this.peek() === ",") {
          // jsonrepair 3.15 accepts one extra comma immediately before the
          // closing bracket (for example `[1, 2,,]`). Keep that compatibility
          // without accepting empty array elements in the middle.
          const checkpoint = this.position;
          this.position++;
          this.skipIgnorable(true, true);
          if (this.peek() === "]") {
            this.position++;
            break;
          }
          this.position = checkpoint;
          this.pendingArraySplit = true;
          this.missingCloser("]");
          break;
        }

        if (this.peek() === "]") {
          this.position++;
          break;
        }
        // Synthesize a missing `]`, leaving `}` for the containing object.
        if (this.peek() === "}" || this.atEnd()) {
          this.missingCloser("]");
          break;
        }
        if (this.skipEllipsis()) continue;

        values.push(this.parseValue());
        this.skipIgnorable(true);
        if (this.peek() === ",") {
          this.pendingArraySplit = false;
          this.position++;
          continue;
        }
        if (this.peek() === "]") {
          this.position++;
          break;
        }
        if (this.peek() === "}" || this.atEnd()) {
          this.missingCloser("]");
          break;
        }
        // Otherwise the comma was omitted; parse another value.
      }

      return `[${values.join(",")}]`;
    } finally {
      this.depth--;
    }
  }

  private parseObjectKey(): string {
    if (isQuote(this.peek()) || this.startsEscapedString() || this.startsHtmlQuotedString()) {
      return JSON.stringify(this.parseStringValue());
    }
    const pythonKey = this.tryParsePythonPrefixedStringValue();
    if (pythonKey !== null) return JSON.stringify(pythonKey);

    const start = this.position;
    while (!this.atEnd()) {
      const char = this.peek();
      if (char === undefined || isQuote(char) || ":,{}[]\n\r".includes(char)) {
        break;
      }
      if (char === "/" && (this.peek(1) === "/" || this.peek(1) === "*")) {
        break;
      }
      this.position++;
    }

    const key = trimJsonWhitespace(this.input.slice(start, this.position));
    if (key.length === 0) throw this.syntaxError("Expected an object key");
    return JSON.stringify(key);
  }

  private parseStringValue(): string {
    const escapedBoundary = this.startsEscapedString();
    const openingEntity = escapedBoundary ? null : matchHtmlEntity(this.input, this.position);
    const openedByEntity = openingEntity !== null && isQuote(openingEntity.char);
    const openingQuote = escapedBoundary
      ? this.peek(1)
      : openedByEntity
        ? openingEntity.char
        : this.peek();
    if (openingQuote === undefined || !isQuote(openingQuote)) {
      throw this.syntaxError("Expected a string");
    }
    if (
      !escapedBoundary &&
      !openedByEntity &&
      (openingQuote === '"' || openingQuote === "'") &&
      this.input[this.position + 1] === openingQuote &&
      this.input[this.position + 2] === openingQuote
    ) {
      const afterTriple = this.input[this.position + 3];
      if (afterTriple !== undefined && !":,}]".includes(afterTriple)) {
        return this.parseTripleQuotedString(openingQuote);
      }
    }
    const quoteFamily = closingQuotesFor(openingQuote);
    this.position += escapedBoundary ? 2 : openedByEntity ? openingEntity.length : 1;

    let value = "";
    let hasEndQuote = false;
    while (!this.atEnd()) {
      const char = this.peek();
      if (char === undefined) break;

      if (openedByEntity && char === "&") {
        const entity = matchHtmlEntity(this.input, this.position);
        if (entity !== null) {
          if (
            quoteFamily.has(entity.char) &&
            this.isLikelyClosingQuoteAfter(this.position + entity.length)
          ) {
            this.position += entity.length;
            return value;
          }
          value += entity.char;
          this.position += entity.length;
          continue;
        }
      }

      const quotePosition = escapedBoundary && char === "\\" ? this.position + 1 : this.position;
      const quote = this.input[quotePosition];
      if (quoteFamily.has(quote ?? "")) {
        if (this.isLikelyClosingQuote(quotePosition)) {
          this.position = quotePosition + 1;
          return value;
        }
        // A quote followed immediately by more text is usually an unescaped
        // quote inside the string (for example: "say "hello"").
        value += quote;
        this.position = quotePosition + 1;
        continue;
      }

      if (char === "\\") {
        value += this.parseEscapeSequence();
        continue;
      }

      // If the final container closer is reached without an end quote, leave
      // it for the object/array parser and synthesize the quote here.
      if (
        (char === "}" || char === "]") &&
        !hasEndQuote &&
        this.onlyIgnorableAfter(this.position + 1)
      ) {
        // Comment markers may still be literal string content. Prefer a real
        // end quote over the truncated-string fallback, checking the suffix once.
        hasEndQuote = this.hasClosingQuoteAfter(
          this.position + 1,
          quoteFamily,
          escapedBoundary,
          openedByEntity,
        );
        if (!hasEndQuote) {
          this.missingCloser("quote");
          return trimJsonWhitespaceEnd(value);
        }
      }

      value += char;
      this.position++;
    }

    this.missingCloser("quote");
    return trimJsonWhitespaceEnd(value);
  }

  private parseTripleQuotedString(quote: string): string {
    const delimiter = quote.repeat(3);
    this.position += 3;
    let value = "";
    while (!this.atEnd()) {
      if (this.input.startsWith(delimiter, this.position)) {
        if (value.length > 0 && this.input[this.position + 3] === quote) {
          value += quote;
          this.position++;
          continue;
        }
        this.position += 3;
        return value;
      }
      const char = this.peek();
      if (char === undefined) break;
      if (char === "\\") {
        value += this.parseEscapeSequence();
        continue;
      }
      value += char;
      this.position++;
    }
    this.missingCloser("quote");
    return trimJsonWhitespaceEnd(value);
  }

  private hasClosingQuoteAfter(
    start: number,
    quoteFamily: ReadonlySet<string>,
    escapedBoundary: boolean,
    openedByEntity: boolean,
  ): boolean {
    // Requests advance with the parser. Reuse a previously found end quote
    // until the next request passes it; otherwise many strings can search the
    // same suffix. Quote family and boundary encoding have independent scans.
    const mode =
      QUOTE_FAMILY_INDEX.get(quoteFamily)! * 3 + (escapedBoundary ? 1 : openedByEntity ? 2 : 0);
    this.closingQuoteSearches ??= [];
    const searches = this.closingQuoteSearches;
    const cached = searches[mode];
    if (cached !== undefined && start >= cached.start && start <= cached.end) {
      return cached.end < this.input.length;
    }
    let end = this.input.length;
    for (let index = start; index < this.input.length; index++) {
      const char = this.input[index];
      if (openedByEntity && char === "&") {
        const entity = matchHtmlEntity(this.input, index);
        if (entity !== null) {
          if (quoteFamily.has(entity.char)) {
            if (this.isLikelyClosingQuoteAfter(index + entity.length, false)) {
              end = index;
              break;
            }
          }
          index += entity.length - 1;
          continue;
        }
      }
      const quotePosition = escapedBoundary && char === "\\" ? index + 1 : index;
      if (quoteFamily.has(this.input[quotePosition] ?? "")) {
        if (this.isLikelyClosingQuoteAfter(quotePosition + 1, false)) {
          end = quotePosition;
          break;
        }
      }
      if (char === "\\") index++;
    }
    searches[mode] = { start, end };
    return end < this.input.length;
  }

  private parseString(): string {
    return this.parseStringWithInitial(this.parseStringValue());
  }

  private parseStringWithInitial(initial: string): string {
    let value = initial;
    while (true) {
      const checkpoint = this.position;
      this.skipIgnorable();
      if (this.peek() !== "+") {
        this.position = checkpoint;
        break;
      }

      this.position++;
      this.skipIgnorable();
      const nextPrefixed = this.tryParsePythonPrefixedStringValue();
      if (nextPrefixed !== null) {
        value += nextPrefixed;
        continue;
      }
      if (!isQuote(this.peek()) && !this.startsEscapedString() && !this.startsHtmlQuotedString()) {
        this.position = checkpoint;
        break;
      }
      value += this.parseStringValue();
    }
    return JSON.stringify(value);
  }

  private tryParsePythonPrefixedStringValue(): string | null {
    // Do not accept Python-prefixed strings when validating closed containers
    // during bare-JSON recovery, so desynchronized fragments like `[b'":"'a[b]`
    // cannot be mistaken for complete containers.
    if (this.requireCompleteDelimiters) return null;
    const first = this.peek();
    if (first === undefined) return null;
    const second = this.peek(1);
    const third = this.peek(2);

    let prefixLen = 0;
    let isRaw = false;
    const c1 = first.toLowerCase();
    if (
      (c1 === "r" || c1 === "b" || c1 === "u" || c1 === "f") &&
      (second === '"' || second === "'")
    ) {
      prefixLen = 1;
      isRaw = c1 === "r";
    } else if (second !== undefined && (third === '"' || third === "'")) {
      const pair = c1 + second.toLowerCase();
      if (pair === "rb" || pair === "br" || pair === "rf" || pair === "fr") {
        prefixLen = 2;
        isRaw = true;
      }
    }
    if (prefixLen === 0) return null;

    this.position += prefixLen;
    if (!isRaw) return this.parseStringValue();
    return this.parseRawStringValue(this.peek()!);
  }

  private parseRawStringValue(quote: string): string {
    if (
      this.input[this.position + 1] === quote &&
      this.input[this.position + 2] === quote &&
      this.input[this.position + 3] !== undefined &&
      !":,}]".includes(this.input[this.position + 3]!)
    ) {
      const delimiter = quote.repeat(3);
      this.position += 3;
      let value = "";
      while (!this.atEnd()) {
        if (this.input.startsWith(delimiter, this.position)) {
          if (value.length > 0 && this.input[this.position + 3] === quote) {
            value += quote;
            this.position++;
            continue;
          }
          this.position += 3;
          return value;
        }
        const char = this.peek()!;
        if (char === "\\" && (this.peek(1) === "\\" || this.peek(1) === quote)) {
          value += `\\${this.peek(1)!}`;
          this.position += 2;
          continue;
        }
        value += char;
        this.position++;
      }
      this.missingCloser("quote");
      return trimJsonWhitespaceEnd(value);
    }

    this.position++;
    let value = "";
    while (!this.atEnd()) {
      const char = this.peek()!;
      if (char === "\\" && (this.peek(1) === "\\" || this.peek(1) === quote)) {
        value += `\\${this.peek(1)!}`;
        this.position += 2;
        continue;
      }
      if (char === quote) {
        this.position++;
        return value;
      }
      value += char;
      this.position++;
    }
    this.missingCloser("quote");
    return trimJsonWhitespaceEnd(value);
  }

  private parseEscapeSequence(): string {
    this.position++;
    const escaped = this.peek();
    if (escaped === undefined) return "";

    const value = ESCAPE_CHARACTERS.get(escaped);
    if (value !== undefined) {
      this.position++;
      return value;
    }

    if (escaped === "u") {
      if (this.peek(1) === "{") {
        let cursor = this.position + 2;
        const hexStart = cursor;
        let codePoint = 0;
        while (cursor < this.input.length && isHexDigit(this.input[cursor])) {
          if (codePoint <= 0x10ffff) {
            codePoint = codePoint * 16 + Number.parseInt(this.input[cursor]!, 16);
          }
          cursor++;
        }
        if (cursor > hexStart && this.input[cursor] === "}" && codePoint <= 0x10ffff) {
          this.position = cursor + 1;
          return String.fromCodePoint(codePoint);
        }
        if (cursor >= this.input.length) {
          this.position = this.input.length;
          return "";
        }
        throw this.syntaxError("Invalid Unicode escape sequence");
      }
      const hex = this.input.slice(this.position + 1, this.position + 5);
      if (/^[\da-fA-F]{4}$/.test(hex)) {
        this.position += 5;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      if (this.position + 5 >= this.input.length) {
        this.position = this.input.length;
        return "";
      }
      throw this.syntaxError("Invalid Unicode escape sequence");
    }

    if (escaped === "x") {
      const hex = this.input.slice(this.position + 1, this.position + 3);
      if (/^[\da-fA-F]{2}$/.test(hex)) {
        this.position += 3;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      if (this.position + 3 >= this.input.length && /^[\da-fA-F]*$/.test(hex)) {
        this.position = this.input.length;
        return "";
      }
    }

    if (escaped === "0") {
      const next = this.peek(1);
      if (next === undefined || next < "0" || next > "7") {
        this.position++;
        return "\0";
      }
    }

    if (escaped === "\n" || escaped === "\r") {
      this.position++;
      if (escaped === "\r" && this.peek() === "\n") this.position++;
      return "\n";
    }

    // JSON does not allow escapes such as `\q`. Removing the unnecessary
    // backslash retains the intended character and mirrors common JS repair.
    this.position++;
    return escaped;
  }

  private tryParseKeyword(): string | null {
    for (const [source, repaired] of KEYWORDS) {
      if (!this.input.startsWith(source, this.position)) continue;
      const boundaryIndex = this.position + source.length;
      const next = this.input[boundaryIndex];
      if (
        next !== undefined &&
        !this.isValueBoundaryAt(boundaryIndex) &&
        !isQuote(next) &&
        !this.input.startsWith("...", boundaryIndex)
      ) {
        continue;
      }
      this.position = boundaryIndex;
      return repaired;
    }
    return null;
  }

  private tryParseNumber(): string | null {
    const start = this.position;
    let cursor = start;

    const leadingPlus = this.input[cursor] === "+";
    if (leadingPlus || this.input[cursor] === "-") {
      cursor++;
      if (!leadingPlus && this.isValueBoundaryAt(cursor)) {
        this.position = cursor;
        return "-0";
      }
    }

    const hasLeadingDot = this.input[cursor] === "." && isDigit(this.input[cursor + 1]);
    if (!hasLeadingDot && !isDigit(this.input[cursor])) return null;
    while (isDigit(this.input[cursor])) cursor++;

    if (this.input[cursor] === ".") {
      cursor++;
      const fractionStart = cursor;
      while (isDigit(this.input[cursor])) cursor++;
      const afterFraction = this.input[cursor];
      if (
        cursor === fractionStart &&
        afterFraction !== undefined &&
        afterFraction !== "e" &&
        afterFraction !== "E" &&
        !this.isValueBoundaryAt(cursor)
      ) {
        return null;
      }
    }

    if (this.input[cursor] === "e" || this.input[cursor] === "E") {
      cursor++;
      if (this.input[cursor] === "+" || this.input[cursor] === "-") cursor++;
      const exponentStart = cursor;
      while (isDigit(this.input[cursor])) cursor++;
      if (cursor === exponentStart && !this.isValueBoundaryAt(cursor)) {
        return null;
      }
    }

    if (!this.isValueBoundaryAt(cursor)) return null;

    const raw = this.input.slice(start, cursor);
    this.position = cursor;

    if (/^[+-]?0\d/.test(raw)) return JSON.stringify(raw);

    let repaired = leadingPlus ? raw.slice(1) : raw;
    if (repaired.startsWith(".")) repaired = `0${repaired}`;
    else if (repaired.startsWith("-.")) repaired = `-0.${repaired.slice(2)}`;
    if (/\.([eE])/.test(repaired)) repaired = repaired.replace(".", ".0");
    else if (repaired.endsWith(".")) repaired += "0";
    if (/[eE][+-]?$/.test(repaired)) repaired += "0";
    return repaired;
  }

  private parseUnquotedValue(): string {
    const start = this.position;
    while (!this.atEnd()) {
      const char = this.peek();
      if (
        char === undefined ||
        isQuote(char) ||
        ",{}[]\n\r".includes(char) ||
        (this.parenDepth > 0 && char === ")")
      ) {
        break;
      }
      if (
        char === "/" &&
        (this.peek(1) === "/" || this.peek(1) === "*") &&
        (this.position === start || isWhitespace(this.input[this.position - 1]))
      ) {
        break;
      }
      if (
        char === "#" &&
        this.position > start &&
        isWhitespace(this.input[this.position - 1]) &&
        (this.peek(1) === undefined ||
          this.peek(1) === " " ||
          this.peek(1) === "\t" ||
          this.peek(1) === "\n" ||
          this.peek(1) === "\r")
      ) {
        break;
      }
      this.position++;
    }

    const value = trimJsonWhitespace(this.input.slice(start, this.position));
    if (value.length === 0) throw this.syntaxError("Expected a JSON value");

    // A lone end quote most likely belongs to this unquoted string.
    if (isQuote(this.peek()) && this.isLikelyClosingQuote(this.position)) {
      if (this.requireCompleteDelimiters) throw this.syntaxError("Missing opening quote");
      this.position++;
    }
    return value === "undefined" ? "null" : JSON.stringify(value);
  }

  /**
   * Parse Python tuples (`()`, `(42,)`, `(10, 20)`) as JSON arrays and unwrap
   * parenthesized structured/literal values (`({"ok": true})`, `(42)`), while
   * falling back to an unquoted string for prose like `{note: (optional) value}`.
   */
  private tryParseParenthesized(): string | null {
    if (this.requireCompleteDelimiters || this.peek() !== "(") return null;
    const checkpoint = this.position;
    const isOutermost = this.parenDepth === 0;
    this.enterNesting();
    this.parenDepth++;
    this.position++;

    const values: string[] = [];
    let sawComma = false;
    let firstWasUnquoted = false;
    let closed = false;
    try {
      this.skipIgnorable(true, true);
      if (this.peek() === ")") {
        this.position++;
        closed = true;
      } else {
        while (!this.atEnd()) {
          this.skipIgnorable(true, true);
          if (this.peek() === ")") {
            this.position++;
            closed = true;
            break;
          }
          if (this.peek() === "}" || this.peek() === "]") {
            this.missingCloser(")");
            break;
          }
          if (this.skipEllipsis()) continue;
          const item = this.parseValue();
          if (values.length === 0) firstWasUnquoted = this.lastValueWasUnquoted;
          values.push(item);
          this.skipIgnorable(true);
          if (this.peek() === ",") {
            sawComma = true;
            this.position++;
            continue;
          }
          if (this.peek() === ")") {
            this.position++;
            closed = true;
            break;
          }
          if (this.peek() === "}" || this.peek() === "]" || this.atEnd()) {
            this.missingCloser(")");
            break;
          }
        }
      }
    } catch (err) {
      if (isOutermost && !this.exceededNestingDepth) {
        this.position = checkpoint;
        return null;
      }
      throw err;
    } finally {
      this.parenDepth--;
      this.depth--;
    }

    if (isOutermost) {
      const afterClose = this.position;
      this.skipIgnorable(true);
      const next = this.peek();
      const validBoundary =
        next === undefined || next === "," || next === "}" || next === "]" || next === ";";
      const bareProseSingle = values.length === 1 && !sawComma && firstWasUnquoted;
      if ((closed && !validBoundary) || bareProseSingle) {
        this.position = checkpoint;
        return null;
      }
      this.position = afterClose;
    }

    if (values.length === 1 && !sawComma) return values[0]!;
    return `[${values.join(",")}]`;
  }

  private tryParseFunctionCall(): string | null {
    if (!isIdentifierStart(this.peek())) return null;

    const checkpoint = this.position;
    let next = this.position + 1;
    while (isIdentifierPart(this.input[next])) next++;
    const firstIdent = this.input.slice(this.position, next);
    let calleeEnd = next;
    while (this.input[calleeEnd] === "." && isIdentifierStart(this.input[calleeEnd + 1])) {
      calleeEnd += 2;
      while (isIdentifierPart(this.input[calleeEnd])) calleeEnd++;
    }
    let calleeName = this.input.slice(this.position, calleeEnd);
    next = calleeEnd;
    while (isWhitespace(this.input[next])) next++;
    if (firstIdent === "new" && isIdentifierStart(this.input[next])) {
      const ctorStart = next;
      next++;
      while (isIdentifierPart(this.input[next])) next++;
      while (this.input[next] === "." && isIdentifierStart(this.input[next + 1])) {
        next += 2;
        while (isIdentifierPart(this.input[next])) next++;
      }
      calleeName = this.input.slice(ctorStart, next);
      while (isWhitespace(this.input[next])) next++;
    }
    if (this.input[next] !== "(") return null;

    const isOutermost = this.parenDepth === 0;
    this.position = next + 1;
    this.enterNesting();
    this.parenDepth++;
    const args: string[] = [];
    let closed = false;
    try {
      this.skipIgnorable(true, true);
      if (this.peek() !== ")") {
        while (!this.atEnd()) {
          this.skipIgnorable(true, true);
          if (this.peek() === ")") break;
          if (this.peek() === "}" || this.peek() === "]") break;
          if (this.skipEllipsis()) continue;
          args.push(this.parseValue());
          this.skipIgnorable(true);
          if (this.peek() === ",") {
            this.position++;
            continue;
          }
          break;
        }
      }
    } finally {
      this.parenDepth--;
      this.depth--;
    }
    this.skipIgnorable(true);
    if (this.peek() === ")") {
      this.position++;
      closed = true;
    } else {
      this.missingCloser(")");
    }

    // If an outermost unquoted-looking call like `item(1) and more` is followed
    // by trailing prose on the same line, roll back so `parseUnquotedValue()`
    // preserves the whole phrase instead of failing on `and more`.
    if (isOutermost && closed && this.peek() !== ";") {
      const afterClose = this.position;
      const sep = this.skipIgnorable(true);
      const after = this.peek();
      const validBoundary =
        sep.sawNewline ||
        after === undefined ||
        after === "," ||
        after === "}" ||
        after === "]" ||
        after === ";" ||
        isQuote(after) ||
        this.looksLikeObjectKeyAt(this.position);
      if (!validBoundary && isPlainUnquotedCallSpan(this.input, checkpoint, afterClose)) {
        this.position = checkpoint;
        return null;
      }
      this.position = afterClose;
    }

    if (this.peek() === ";") this.position++;

    if (args.length === 0) {
      if (calleeName === "dict") return "{}";
      if (
        calleeName === "list" ||
        calleeName === "set" ||
        calleeName === "tuple" ||
        calleeName === "frozenset"
      ) {
        return "[]";
      }
      return "null";
    }
    return args.length === 1 ? args[0]! : `[${args.join(",")}]`;
  }

  private tryParseRegularExpression(): string | null {
    const start = this.position;
    let cursor = start + 1;
    let escaped = false;
    let inCharClass = false;
    let closed = false;
    while (cursor < this.input.length) {
      const char = this.input[cursor]!;
      if (char === "\n" || char === "\r") return null;
      cursor++;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "[") {
        inCharClass = true;
        continue;
      }
      if (char === "]") {
        inCharClass = false;
        continue;
      }
      if (char === "/" && !inCharClass) {
        closed = true;
        break;
      }
    }
    if (!closed) return null;
    while (cursor < this.input.length && isRegexFlag(this.input[cursor])) cursor++;
    // If followed by another `/` or non-boundary char (e.g. `/usr/local/bin`),
    // treat this as an unquoted path/value rather than a JS regex literal.
    const next = this.input[cursor];
    if (
      next !== undefined &&
      !isWhitespace(next) &&
      !",}]".includes(next) &&
      !(this.parenDepth > 0 && next === ")")
    ) {
      return null;
    }
    this.position = cursor;
    return JSON.stringify(this.input.slice(start, cursor));
  }

  private skipEllipsis(): boolean {
    if (!this.input.startsWith("...", this.position)) return false;
    this.position += 3;
    // With six dots, jsonrepair treats the first triplet as an ellipsis marker
    // and preserves the second triplet as a string value.
    if (this.input.startsWith("...", this.position)) return false;
    this.skipIgnorable();
    if (this.peek() === ",") this.position++;
    return true;
  }

  private skipIgnorable(
    allowHashComment = false,
    requireHashSpace = false,
  ): { sawNewline: boolean } {
    let sawNewline = false;
    while (!this.atEnd()) {
      const char = this.peek();
      if (char !== undefined && isWhitespace(char)) {
        if (char === "\n" || char === "\r") sawNewline = true;
        this.position++;
        continue;
      }
      // `key://...` is a URL glued to its colon (`{see http://x}`), not a comment.
      if (char === "/" && this.peek(1) === "/" && this.input[this.position - 1] !== ":") {
        this.position += 2;
        while (!this.atEnd() && this.peek() !== "\n" && this.peek() !== "\r") this.position++;
        continue;
      }
      if (char === "/" && this.peek(1) === "*") {
        this.position += 2;
        while (!this.atEnd() && !(this.peek() === "*" && this.peek(1) === "/")) {
          if (this.peek() === "\n" || this.peek() === "\r") sawNewline = true;
          this.position++;
        }
        if (!this.atEnd()) this.position += 2;
        continue;
      }
      if (allowHashComment && char === "#") {
        const afterHash = this.peek(1);
        if (
          !requireHashSpace ||
          afterHash === undefined ||
          afterHash === " " ||
          afterHash === "\t" ||
          afterHash === "\n" ||
          afterHash === "\r"
        ) {
          this.position++;
          while (!this.atEnd() && this.peek() !== "\n" && this.peek() !== "\r") this.position++;
          continue;
        }
      }
      break;
    }
    return { sawNewline };
  }

  private isLikelyClosingQuote(index: number): boolean {
    return this.isLikelyClosingQuoteAfter(index + 1);
  }

  private isLikelyClosingQuoteAfter(afterQuote: number, allowMissingComma = true): boolean {
    const next = this.nextSignificantIndex(afterQuote);
    const canOmitComma = allowMissingComma && next > afterQuote;
    // Rejected speculative quotes after comments often jump to the same token.
    // Key by `(next, canOmitComma)` so repeated scans stay linear.
    const cacheKey = next * 2 + (canOmitComma ? 1 : 0);
    const cached = this.closingBoundaryCache?.get(cacheKey);
    if (cached !== undefined) return cached;
    const char = this.input[next];
    // Whitespace between the quote and a new value generally means the comma
    // was omitted. With no whitespace, assume the quote itself was unescaped.
    // A speculative end quote inside trailing comment prose needs a stronger
    // boundary than whitespace before another bare word.
    const result =
      char === undefined ||
      ",:[]{}+);".includes(char) ||
      isQuote(char) ||
      (isDigit(char) && !this.bareTokenRunsIntoQuote(next)) ||
      (canOmitComma && this.canStartValueAt(next) && !this.bareTokenRunsIntoQuote(next)) ||
      this.isInlineHashCommentAt(next, canOmitComma) ||
      this.isKeywordAt(next) ||
      this.looksLikeObjectKeyAt(next);
    if (this.significantIndices !== undefined || this.boundaryScanWork > 256) {
      this.closingBoundaryCache ??= new Map();
      this.closingBoundaryCache.set(cacheKey, result);
    }
    return result;
  }

  private isInlineHashCommentAt(index: number, canOmitComma: boolean): boolean {
    if (!canOmitComma || this.input[index] !== "#") return false;
    const next = this.input[index + 1];
    if (next !== undefined && next !== " " && next !== "\t" && next !== "\n" && next !== "\r") {
      return false;
    }
    // Only treat `# ...` as a trailing comment if no quote appears before EOL,
    // so `"use "foo" # bar"` keeps its unescaped inner quote.
    for (let i = index + 1; i < this.input.length; i++) {
      const ch = this.input[i];
      if (ch === "\n" || ch === "\r") {
        this.boundaryScanWork += i - index;
        return true;
      }
      if (isQuote(ch)) {
        this.boundaryScanWork += i - index;
        return false;
      }
    }
    this.boundaryScanWork += this.input.length - index;
    return true;
  }

  /**
   * Whether a bare word or number at `start` runs into a quote before any delimiter.
   * `['x' abc]` / `['x'1]` are missing commas before a value, but in
   * `"said "hi" ok"` or `"version "2" released"` the token ends at a quote, so
   * the quote before it was unescaped string content. The scan stops at the
   * first quote, so successive calls cover disjoint ranges.
   */
  private bareTokenRunsIntoQuote(start: number): boolean {
    if (
      !isUnicodeWordStart(this.input[start]) &&
      !isDigit(this.input[start]) &&
      !this.startsSignedOrDecimalNumberAt(start)
    ) {
      return false;
    }
    for (let index = start + 1; index < this.input.length; index++) {
      const char = this.input[index];
      if (char === undefined || ",:[]{}\n\r".includes(char)) {
        this.boundaryScanWork += index - start;
        return false;
      }
      if (isQuote(char)) {
        this.boundaryScanWork += index - start;
        return true;
      }
    }
    this.boundaryScanWork += this.input.length - start;
    return false;
  }

  private isKeywordAt(index: number): boolean {
    for (const [keyword] of KEYWORDS) {
      if (!this.input.startsWith(keyword, index)) continue;
      const next = this.input[index + keyword.length];
      if (next === undefined || isWhitespace(next) || ",}]".includes(next)) return true;
    }
    return false;
  }

  private looksLikeObjectKeyAt(start: number): boolean {
    if (!isUnicodeWordStart(this.input[start])) return false;
    for (let index = start + 1; index < this.input.length; index++) {
      const char = this.input[index];
      if (char === ":") {
        this.boundaryScanWork += index - start;
        return true;
      }
      if (isUnicodeWordPart(char) || char === "-" || isWhitespace(char)) continue;
      this.boundaryScanWork += index - start;
      return false;
    }
    this.boundaryScanWork += this.input.length - start;
    return false;
  }

  private nextSignificantIndex(start: number): number {
    const cached = this.significantIndices;
    if (cached !== undefined) return cached[start] ?? this.input.length;
    let index = start;
    while (index < this.input.length) {
      const char = this.input[index];
      if (char !== undefined && isWhitespace(char)) {
        index++;
        continue;
      }
      if (char === "/" && this.input[index + 1] === "/") {
        index += 2;
        while (index < this.input.length && !"\n\r".includes(this.input[index] ?? "")) index++;
        continue;
      }
      if (char === "/" && this.input[index + 1] === "*") {
        const close = this.input.indexOf("*/", index + 2);
        if (close === -1) {
          index = this.input.length;
          break;
        }
        index = close + 2;
        continue;
      }
      break;
    }
    // All callers share this budget, including failed onlyIgnorableAfter checks.
    // At most two input lengths can be scanned before a single full index is
    // built. Ordinary nonoverlapping whitespace/comment skips need no table.
    this.significantScanWork += index - start;
    if (this.significantScanWork > this.input.length) this.prepareSignificantIndices();
    return index;
  }

  private prepareSignificantIndices(): void {
    if (this.significantIndices !== undefined) return;
    const end = this.input.length;
    const values = new Uint32Array(end + 1);
    values[end] = end;
    let lineEnd = end;
    let blockClose = end;
    let nextBlockClose = end;
    // Resolve whitespace/comment prefixes once, including overlapping /*/.
    for (let index = end - 1; index >= 0; index--) {
      const char = this.input[index];
      const next = this.input[index + 1];
      if (char === "\n" || char === "\r") lineEnd = index;
      if (char === "*" && next === "/") {
        nextBlockClose = blockClose;
        blockClose = index;
      }
      let significant = index;
      if (isWhitespace(char)) {
        significant = values[index + 1]!;
      } else if (char === "/" && next === "/") {
        significant = values[lineEnd]!;
      } else if (char === "/" && next === "*") {
        const close = blockClose === index + 1 ? nextBlockClose : blockClose;
        significant = close === end ? end : values[close + 2]!;
      }
      values[index] = significant;
    }
    this.significantIndices = values;
  }

  private onlyIgnorableAfter(start: number): boolean {
    return this.nextSignificantIndex(start) >= this.input.length;
  }

  private canStartValue(char: string | undefined): boolean {
    return (
      char !== undefined &&
      (char === "{" ||
        char === "[" ||
        char === "/" ||
        char === "-" ||
        isQuote(char) ||
        isDigit(char) ||
        isUnicodeWordStart(char))
    );
  }

  private isValueBoundaryAt(index: number): boolean {
    const char = this.input[index];
    if (char === undefined) return true;
    if (isWhitespace(char) || ",[]{}".includes(char)) return true;
    if (this.parenDepth > 0 && char === ")") return true;
    if (char === "/" && (this.input[index + 1] === "/" || this.input[index + 1] === "*")) {
      return true;
    }
    return false;
  }

  private startsSignedOrDecimalNumberAt(index: number): boolean {
    const ch = this.input[index];
    if (ch === ".") return isDigit(this.input[index + 1]);
    if (ch === "+") {
      const next = this.input[index + 1];
      return isDigit(next) || (next === "." && isDigit(this.input[index + 2]));
    }
    return false;
  }

  private canStartValueAt(index: number): boolean {
    return (
      this.canStartValue(this.input[index]) ||
      this.startsSignedOrDecimalNumberAt(index) ||
      isQuote(matchHtmlEntity(this.input, index)?.char)
    );
  }

  private startsEscapedString(): boolean {
    return this.peek() === "\\" && isQuote(this.peek(1));
  }

  private startsHtmlQuotedString(): boolean {
    return isQuote(matchHtmlEntity(this.input, this.position)?.char);
  }

  private peek(offset = 0): string | undefined {
    return this.input[this.position + offset];
  }

  private atEnd(): boolean {
    return this.position >= this.input.length;
  }

  private syntaxError(message: string): SyntaxError {
    return new SyntaxError(`${message} at position ${this.position}`);
  }
}

function isPlainUnquotedCallSpan(input: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const ch = input[i];
    if (ch === undefined || isQuote(ch) || ",{}[]\n\r".includes(ch)) return false;
  }
  return true;
}

function isContainer(repaired: string): boolean {
  return repaired[0] === "{" || repaired[0] === "[";
}

function isQuote(char: string | undefined): boolean {
  return char !== undefined && (DOUBLE_QUOTES.has(char) || SINGLE_QUOTES.has(char));
}

function isDigit(char: string | undefined): boolean {
  return char !== undefined && char >= "0" && char <= "9";
}

function isRegexFlag(char: string | undefined): boolean {
  return char !== undefined && "dgimsuvy".includes(char);
}

function isIdentifierStart(char: string | undefined): boolean {
  return (
    char !== undefined &&
    ((char >= "A" && char <= "Z") || (char >= "a" && char <= "z") || char === "_" || char === "$")
  );
}

function isIdentifierPart(char: string | undefined): boolean {
  return isIdentifierStart(char) || isDigit(char);
}

function isUnicodeWordStart(char: string | undefined): boolean {
  return (
    isIdentifierStart(char) ||
    (char !== undefined && char >= "\u0080" && isWordCharacter(char) && !isDigit(char))
  );
}

function isUnicodeWordPart(char: string | undefined): boolean {
  return (
    isIdentifierPart(char) || (char !== undefined && char >= "\u0080" && isWordCharacter(char))
  );
}

function isWhitespace(char: string | undefined): boolean {
  return char !== undefined && (/\s/u.test(char) || char === "\u180e" || char === "\u200b");
}

function trimJsonWhitespace(value: string): string {
  let start = 0;
  while (start < value.length && isJsonWhitespace(value[start])) start++;

  let end = value.length;
  while (end > start && isJsonWhitespace(value[end - 1])) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

function trimJsonWhitespaceEnd(value: string): string {
  let end = value.length;
  while (end > 0 && isJsonWhitespace(value[end - 1])) end--;
  return end === value.length ? value : value.slice(0, end);
}

function isJsonWhitespace(char: string | undefined): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

interface HtmlEntity {
  char: string;
  length: number;
}

function matchHtmlEntity(input: string, index: number): HtmlEntity | null {
  if (input[index] !== "&") return null;

  for (const [name, char] of NAMED_HTML_ENTITIES) {
    const entity = `&${name};`;
    if (input.startsWith(entity, index)) return { char, length: entity.length };
  }

  if (input[index + 1] !== "#") return null;
  let cursor = index + 2;
  let radix = 10;
  if (input[cursor] === "x" || input[cursor] === "X") {
    radix = 16;
    cursor++;
  }

  const digitsStart = cursor;
  const maxEnd = Math.min(input.length, index + 12);
  while (cursor < maxEnd && (radix === 16 ? isHexDigit(input[cursor]) : isDigit(input[cursor]))) {
    cursor++;
  }
  if (cursor === digitsStart || input[cursor] !== ";") return null;

  const codePoint = Number.parseInt(input.slice(digitsStart, cursor), radix);
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return null;
  return {
    char: String.fromCodePoint(codePoint),
    length: cursor - index + 1,
  };
}

function isHexDigit(char: string | undefined): boolean {
  return (
    isDigit(char) ||
    (char !== undefined && ((char >= "A" && char <= "F") || (char >= "a" && char <= "f")))
  );
}

function unwrapMarkdownCodeFence(input: string): string {
  const trimmed = input.trim();
  const wrapped =
    (trimmed.startsWith("[```") && trimmed.endsWith("```]")) ||
    (trimmed.startsWith("{```") && trimmed.endsWith("```}")) ||
    (trimmed.startsWith("[~~~") && trimmed.endsWith("~~~]")) ||
    (trimmed.startsWith("{~~~") && trimmed.endsWith("~~~}"));
  const value = wrapped ? trimmed.slice(1, -1).trim() : trimmed;
  const fenceChar = value.startsWith("```") ? "`" : value.startsWith("~~~") ? "~" : null;
  if (fenceChar === null) return input;

  let fenceLen = 3;
  while (value[fenceLen] === fenceChar) fenceLen++;
  const closingFence = value.lastIndexOf(fenceChar.repeat(fenceLen));
  const contentEnd = closingFence > 0 ? closingFence : value.length;
  const newline = value.indexOf("\n", fenceLen);
  let contentStart: number;
  if (newline !== -1 && newline < contentEnd) {
    contentStart = newline + 1;
  } else {
    contentStart = fenceLen;
    while (isWhitespace(value[contentStart])) contentStart++;
    while (isIdentifierPart(value[contentStart]) || value[contentStart] === "-") contentStart++;
    while (isWhitespace(value[contentStart])) contentStart++;
  }
  return value.slice(contentStart, contentEnd).trim();
}
