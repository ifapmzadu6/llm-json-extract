import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  extractJson,
  extractJsonCandidates,
  extractJsonString,
  extractJsonWith,
  LlmJsonExtractError,
  type StandardSchemaV1,
} from "../src/index.js";

describe("extractJsonString", () => {
  it("extracts from <result> tag", () => {
    const out = extractJsonString(`Thinking...\n<result>{"a": 1}</result>\nDone.`);
    expect(out).toBe('{"a": 1}');
  });

  it("picks the last <result> when pickLast=true (default)", () => {
    const text = `Example: <result>{"x": 0}</result>\nFinal: <result>{"x": 9}</result>`;
    expect(extractJsonString(text)).toBe('{"x": 9}');
  });

  it("picks the first when pickLast=false", () => {
    const text = `<result>{"x": 0}</result>\n<result>{"x": 9}</result>`;
    expect(extractJsonString(text, { pickLast: false })).toBe('{"x": 0}');
  });

  it("falls through tag order to <json>", () => {
    const out = extractJsonString(`<json>[1,2,3]</json>`);
    expect(out).toBe("[1,2,3]");
  });

  it("picks the tag that appears LAST in document, not the highest-priority tag", () => {
    // <result> is in the defaults but appears before <output>. pickLast (default)
    // should pick the <output> match because it appears later in the text.
    const text = `<result>{"old": 1}</result>\n\n<output>{"new": 2}</output>`;
    expect(extractJsonString(text)).toBe('{"new": 2}');
  });

  it("picks the FIRST tag occurrence regardless of tag list order when pickLast=false", () => {
    const text = `<output>{"new": 2}</output>\n<result>{"old": 1}</result>`;
    expect(extractJsonString(text, { pickLast: false })).toBe('{"new": 2}');
  });

  it("does NOT match <answer> by default (not in default tag list anymore)", () => {
    // Bare-JSON fallback will still find the inner JSON, but the tag itself
    // is not honored as a tag boundary.
    const out = extractJsonString(`prose <answer>{"a":1}</answer> tail`);
    // Bare JSON falls back to first balanced {...}.
    expect(out).toBe('{"a":1}');
  });

  it("matches <answer> when explicitly enabled", () => {
    const text = `prose <answer>{"a":1}</answer> tail`;
    expect(extractJsonString(text, { tags: ["answer"] })).toBe('{"a":1}');
  });

  it("supports custom tags", () => {
    const out = extractJsonString(`<final>{"ok":true}</final>`, {
      tags: ["final"],
    });
    expect(out).toBe('{"ok":true}');
  });

  it("falls back to ```json fence", () => {
    const out = extractJsonString('Sure!\n```json\n{"a":1}\n```\n');
    expect(out).toBe('{"a":1}');
  });

  it("falls back to bare ``` fence", () => {
    const out = extractJsonString("```\n[1,2]\n```");
    expect(out).toBe("[1,2]");
  });

  it("extracts inline ```json fence", () => {
    const out = extractJsonString('```json {"a":1} ```');
    expect(out).toBe('{"a":1}');
  });

  it("extracts inline bare ``` fence", () => {
    const out = extractJsonString("``` [1,2] ```");
    expect(out).toBe("[1,2]");
  });

  it("prefers inline ```json fence over inline bare ``` fence", () => {
    const out = extractJsonString('```json {"a":1} ``` ``` [2,3] ```');
    expect(out).toBe('{"a":1}');
  });

  it("extracts inline ```json fence with extra whitespace", () => {
    const out = extractJsonString('```json   {"a":1}   ```');
    expect(out).toBe('{"a":1}');
  });

  it("falls back to bare JSON when fence has no separator after language tag", () => {
    const out = extractJsonString('```json{"a":1}```');
    expect(out).toBe('{"a":1}');
  });

  it("returns quickly on an unterminated inline fence with a long whitespace run (no ReDoS)", () => {
    // A `[ \t]+` separator paired with the lazy `[^\n]*?` body used to backtrack
    // polynomially on unterminated fences. This adversarial input must stay linear.
    const evil = `\`\`\`json${" ".repeat(200_000)}x`;
    const start = performance.now();
    const out = extractJsonString(evil);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(out).toBeNull();
  });

  it("does not close a block ```json fence on triple backticks inside a string", () => {
    const out = extractJson('```json\n{"code": "```py"}\n```');
    expect(out).toEqual({ code: "```py" });
  });

  it("does not close a block bare ``` fence on triple backticks inside a string", () => {
    const out = extractJson('```\n{"code": "```py"}\n```');
    expect(out).toEqual({ code: "```py" });
  });

  it("ignores mid-line triple backticks when closing a block fence", () => {
    const out = extractJsonString('```json\n{"a":1}\n```\ntrailing ``` noise');
    expect(out).toBe('{"a":1}');
  });

  it("falls back to bare JSON object", () => {
    const out = extractJsonString('Here you go: {"a":1,"b":2} done.');
    expect(out).toBe('{"a":1,"b":2}');
  });

  it("falls back to bare JSON array", () => {
    const out = extractJsonString("answer is [1, 2, 3] yes");
    expect(out).toBe("[1, 2, 3]");
  });

  it("returns null when nothing JSON-like", () => {
    expect(extractJsonString("just prose here")).toBeNull();
  });

  it("ignores braces inside strings", () => {
    const out = extractJsonString('text {"k":"a } b"} tail');
    expect(out).toBe('{"k":"a } b"}');
  });

  it("handles escaped quotes inside strings", () => {
    const out = extractJsonString('{"k":"a \\"b\\" c"}');
    expect(out).toBe('{"k":"a \\"b\\" c"}');
  });

  it("tag match is case-insensitive", () => {
    expect(extractJsonString('<RESULT>{"a":1}</RESULT>')).toBe('{"a":1}');
  });

  it("tag with attributes works", () => {
    expect(extractJsonString('<result type="json">{"a":1}</result>')).toBe('{"a":1}');
  });
});

describe("extractJson (parse)", () => {
  it("parses repaired JSON (trailing comma)", () => {
    expect(extractJson('<result>{"a":1,}</result>')).toEqual({ a: 1 });
  });

  it("parses repaired JSON (single quotes)", () => {
    expect(extractJson("<result>{'a': 1}</result>")).toEqual({ a: 1 });
  });

  it("parses repaired JSON (line comment)", () => {
    expect(extractJson('<result>{\n// comment\n"a": 1\n}</result>')).toEqual({
      a: 1,
    });
  });

  it("parses repaired JSON (unquoted keys)", () => {
    expect(extractJson("<result>{a: 1, b: 2}</result>")).toEqual({
      a: 1,
      b: 2,
    });
  });

  it("keeps repairable bare JSON candidates with missing nested closers", () => {
    expect(extractJson("{a: [1, 2}")).toEqual({ a: [1, 2] });
  });

  it("repairs missing separators and Python-style literals", () => {
    const text = "<result>{name: 'Ada' active: True values: [1 2 None]}</result>";
    expect(extractJson(text)).toEqual({
      name: "Ada",
      active: true,
      values: [1, 2, null],
    });
  });

  it("repairs missing colons before containers and adjacent primitive values", () => {
    const text = `<result>{"items"["x" null], "nested"{"ok": true}}</result>`;
    expect(extractJson(text)).toEqual({
      items: ["x", null],
      nested: { ok: true },
    });
  });

  it("repairs smart quotes and apostrophes in single-quoted strings", () => {
    const text = String.raw`<result>{“name”: ‘O\'Connor’}</result>`;
    expect(extractJson(text)).toEqual({ name: "O'Connor" });
  });

  it("closes truncated strings and containers", () => {
    expect(extractJson("<result>{items: [1, 2</result>")).toEqual({ items: [1, 2] });
    expect(extractJson("<result>{message: 'done}</result>")).toEqual({ message: "done" });
  });

  it("repairs escaped and concatenated strings", () => {
    const escaped = String.raw`<result>{\"stringified\": \"content\"}</result>`;
    expect(extractJson(escaped)).toEqual({ stringified: "content" });
    expect(extractJson(`<result>{text: "long " + 'text'}</result>`)).toEqual({
      text: "long text",
    });
  });

  it("repairs unescaped quotes and newline-delimited JSON", () => {
    expect(extractJson(`<result>{"text":"She said "hello"."}</result>`)).toEqual({
      text: 'She said "hello".',
    });
    expect(extractJson(`<result>{"id":1}\n{"id":2}</result>`)).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it("repairs fenced JSON inside a tag without the fence extraction fallback", () => {
    const text = "<result>```json\n{answer: 42,}\n```</result>";
    expect(extractJson(text, { tryCodeFence: false })).toEqual({ answer: 42 });
  });

  it("repairs ellipses, multi-word keys, and wrapped values", () => {
    const text = `<result>{first name: 'Ada', values: [1, 2, ..., 9], id: NumberLong(2)}</result>`;
    expect(extractJson(text)).toEqual({
      "first name": "Ada",
      values: [1, 2, 9],
      id: 2,
    });
  });

  it("repair=false rejects malformed input", () => {
    expect(() => extractJson("<result>{a: 1}</result>", { repair: false })).toThrow(
      LlmJsonExtractError,
    );
  });

  it("preserves native JSON.parse semantics for already-valid JSON", () => {
    expect(Object.is(extractJson("<result>-0</result>"), -0)).toBe(true);
  });

  it("repairs truncated numeric symbols", () => {
    expect(Object.is(extractJson("<result>-</result>"), -0)).toBe(true);
    expect(extractJson("<result>1.e2</result>")).toBe(100);
  });

  it("matches jsonrepair 3.15 edge behavior for keys and trailing commas", () => {
    expect(extractJson("<result>{\u00a0a\u00a0:\u00a01}</result>")).toEqual({ "a\u00a0": 1 });
    expect(extractJson("<result>[1,2,,]</result>")).toEqual([1, 2]);
    expect(extractJson("<result>[1,,2]</result>")).toEqual([[1], 2]);
    expect(extractJson("<result>[,,1,2]</result>")).toEqual([[], 1, 2]);
    expect(extractJson("<result>{empty: [,,]}</result>")).toEqual({ empty: [] });
    expect(extractJson("<result>[1,2,......]</result>")).toEqual([1, 2, "..."]);
  });

  it("repairs HTML-encoded quoted JSON supported by jsonrepair 3.15", () => {
    const encoded = "<result>{&quot;message&quot;:&quot;Tom &amp; Jerry &lt;3&quot;}</result>";
    expect(extractJson(encoded)).toEqual({ message: "Tom & Jerry <3" });
    expect(extractJson("<result>&#x22;hello&#x22;</result>")).toBe("hello");
  });

  it("recognizes a missing comma after a primitive value", () => {
    expect(extractJson('<result>{"active":true"count":2}</result>')).toEqual({
      active: true,
      count: 2,
    });
  });

  it("handles long colonless text after a quote without regex backtracking", () => {
    const tail = `a${" ".repeat(50_000)}`;
    expect(extractJson(`<result>{"value":"x"${tail}}</result>`)).toEqual({
      value: 'x"a',
    });
  });

  it("repairs truncated strings with long interior whitespace in linear time", () => {
    const value = `a${"\t".repeat(200_000)}z`;
    const start = performance.now();
    expect(extractJson(`<result>"${value}</result>`)).toBe(value);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("repairs large numeric arrays without copying every remaining suffix", () => {
    const values = Array.from({ length: 5_000 }, (_, index) => index);
    expect(extractJson(`<result>[${values.join(",")},]</result>`)).toEqual(values);
  });

  it("throws extract error when no JSON found", () => {
    try {
      extractJson("nothing here");
      expect.fail("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(LlmJsonExtractError);
      expect((e as LlmJsonExtractError).stage).toBe("extract");
    }
  });
});

describe("extractJsonWith (validation)", () => {
  const User = z.object({
    name: z.string(),
    age: z.number(),
  });

  it("validates via zod schema parse", () => {
    const text = `<result>{"name":"taro","age":32}</result>`;
    const u = extractJsonWith(text, User.parse);
    expect(u).toEqual({ name: "taro", age: 32 });
  });

  it("accepts a schema-like object directly (no .parse unwrap)", () => {
    const text = `<result>{"name":"taro","age":32}</result>`;
    // Passing the zod schema as-is — library detects `.parse` method.
    const u = extractJsonWith(text, User);
    expect(u).toEqual({ name: "taro", age: 32 });
  });

  it("accepts a custom { parse } validator", () => {
    const text = `<result>{"x":1}</result>`;
    const schema = {
      parse: (v: unknown): { x: number } => {
        if (typeof v !== "object" || v === null || !("x" in v)) throw new Error("bad");
        return v as { x: number };
      },
    };
    expect(extractJsonWith(text, schema)).toEqual({ x: 1 });
  });

  it("schema-direct path surfaces validate-stage errors the same way", () => {
    const text = `<result>{"name":"taro"}</result>`;
    try {
      extractJsonWith(text, User);
      expect.fail("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(LlmJsonExtractError);
      expect((e as LlmJsonExtractError).stage).toBe("validate");
    }
  });

  it("validates with a plain function", () => {
    const text = `<result>[1,2,3]</result>`;
    const arr = extractJsonWith(text, (v): number[] => {
      if (!Array.isArray(v)) throw new Error("not array");
      return v as number[];
    });
    expect(arr).toEqual([1, 2, 3]);
  });

  it("throws validate-stage error on schema mismatch", () => {
    const text = `<result>{"name":"taro"}</result>`;
    try {
      extractJsonWith(text, User.parse);
      expect.fail("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(LlmJsonExtractError);
      expect((e as LlmJsonExtractError).stage).toBe("validate");
    }
  });
});

describe("real-world LLM output samples", () => {
  it("handles Claude-style thinking + result", () => {
    const text = `<thinking>
The user asked for a list. Let me build one.
</thinking>
<result>
{
  "items": ["apple", "banana", "cherry"],
  "count": 3,
}
</result>`;
    expect(extractJson(text)).toEqual({
      items: ["apple", "banana", "cherry"],
      count: 3,
    });
  });

  it("handles example-in-prompt + real answer (pickLast)", () => {
    const text = `Format like: <result>{"score": 0}</result>

Here is the actual answer:
<result>{"score": 87}</result>`;
    expect(extractJson(text)).toEqual({ score: 87 });
  });

  it("handles prose + fenced json", () => {
    const text = `Sure, here you go:

\`\`\`json
{
  "ok": true,
  "ids": [1, 2, 3]
}
\`\`\`

Let me know if you need anything else.`;
    expect(extractJson(text)).toEqual({ ok: true, ids: [1, 2, 3] });
  });

  it("handles raw object only", () => {
    expect(extractJson('{"x":1}')).toEqual({ x: 1 });
  });
});

describe("fallthrough across candidates", () => {
  it("falls through to next tag match when the picked one is unparseable", () => {
    // Last <result> is unparseable garbage; earlier one is valid.
    const text = `<result>{"good": 1}</result>\n<result>this is not json at all{</result>`;
    expect(extractJson(text)).toEqual({ good: 1 });
  });

  it("falls through to fence when all tag bodies are unparseable", () => {
    const text = `<result>nope</result>\n\n\`\`\`json\n{"from":"fence"}\n\`\`\``;
    expect(extractJson(text)).toEqual({ from: "fence" });
  });

  it("falls through to bare JSON when fence is also unparseable", () => {
    const text = `<result>nope</result>\n\`\`\`\njust prose\n\`\`\`\n{"from":"bare"}`;
    expect(extractJson(text)).toEqual({ from: "bare" });
  });

  it("extractJsonWith falls through past parseable-but-invalid candidates", () => {
    // First candidate parses but fails schema; second parses and validates.
    const Schema = z.object({ kind: z.literal("real"), value: z.number() });
    const text = `Earlier I wrote {"kind":"placeholder"} but the real answer is:
<result>{"kind": "real", "value": 42}</result>`;
    expect(extractJsonWith(text, Schema.parse)).toEqual({ kind: "real", value: 42 });
  });

  it("throws with last error when no candidate parses or validates", () => {
    const Schema = z.object({ ok: z.literal(true) });
    const text = `<result>{"ok": false}</result>`;
    try {
      extractJsonWith(text, Schema.parse);
      expect.fail("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(LlmJsonExtractError);
      expect((e as LlmJsonExtractError).stage).toBe("validate");
    }
  });

  it("reports the structured candidate's error over a later primitive's", () => {
    // Preferred (last) <result> body is bare prose that repair turns into
    // a string primitive; the earlier <result> is the real structured answer
    // but fails the schema. The reported error should point at the structured
    // candidate, not the stray prose.
    const Schema = z.object({ ok: z.literal(true) });
    const text = `<result>{"ok": false}</result>\n<result>nope</result>`;
    try {
      extractJsonWith(text, Schema.parse);
      expect.fail("should throw");
    } catch (e) {
      const err = e as LlmJsonExtractError;
      expect(err).toBeInstanceOf(LlmJsonExtractError);
      expect(err.stage).toBe("validate");
      expect(err.extracted).toBe('{"ok": false}');
    }
  });
});

describe("edge cases", () => {
  it("handles empty object and array", () => {
    expect(extractJson("<result>{}</result>")).toEqual({});
    expect(extractJson("<result>[]</result>")).toEqual([]);
  });

  it("handles deeply nested structure", () => {
    const text = `<result>${JSON.stringify({ a: { b: { c: { d: [1, [2, [3]]] } } } })}</result>`;
    expect(extractJson(text)).toEqual({ a: { b: { c: { d: [1, [2, [3]]] } } } });
  });

  it("handles unicode and emoji in JSON strings", () => {
    const text = `<result>{"emoji":"🎉","jp":"こんにちは","math":"∑"}</result>`;
    expect(extractJson(text)).toEqual({ emoji: "🎉", jp: "こんにちは", math: "∑" });
  });

  it("handles literal backslash sequences in prose around JSON", () => {
    // A stray backslash in prose used to confuse the brace scanner.
    const text = `Path is C:\\foo\\bar then JSON: {"k":1}`;
    expect(extractJson(text)).toEqual({ k: 1 });
  });

  it("handles escaped quotes correctly inside JSON strings", () => {
    const text = `<result>{"path":"C:\\\\foo\\\\bar","quote":"say \\"hi\\""}</result>`;
    expect(extractJson(text)).toEqual({ path: "C:\\foo\\bar", quote: 'say "hi"' });
  });

  it("handles JSON containing the closing tag string as a value", () => {
    const text = `<result>{"msg":"literal </result> inside"}</result>`;
    expect(extractJsonString(text)).toBe('{"msg":"literal </result> inside"}');
    expect(extractJson(text)).toEqual({ msg: "literal </result> inside" });
  });

  it("handles top-level JSON strings containing the closing tag string", () => {
    const text = `<result>"literal </result> inside"</result>`;
    expect(extractJsonString(text)).toBe('"literal </result> inside"');
    expect(extractJson(text)).toBe("literal </result> inside");
  });

  it("handles comments with quotes and braces in bare JSON", () => {
    const text = `{
      // comment with " and }
      "a": 1,
      /* another comment with " and ] */
      "b": 2,
    }`;
    expect(extractJson(text)).toEqual({ a: 1, b: 2 });
  });

  it.each([
    { name: "single", open: "'", close: "'" },
    { name: "backtick", open: "`", close: "`" },
    { name: "acute", open: "´", close: "´" },
    { name: "smart single", open: "‘", close: "’" },
    { name: "right single", open: "’", close: "’" },
    { name: "smart double", open: "“", close: "”" },
    { name: "right double", open: "”", close: "”" },
    { name: "mixed single family", open: "‘", close: "'" },
    { name: "mixed double family", open: "“", close: '"' },
  ])("preserves brackets and comment markers inside $name quoted bare JSON", ({ open, close }) => {
    const value = "a}b]c{d[e https://example.com /* literal */";
    const body = `{${open}text${close}:${open}${value}${close}}`;
    const text = `Answer: ${body} done.`;
    expect(extractJsonCandidates(text)).toEqual([body]);
    expect(extractJsonString(text)).toBe(body);
    expect(extractJson(text)).toEqual({ text: value });
    expect(() => extractJson(text, { repair: false })).toThrow(
      expect.objectContaining({ stage: "parse", extracted: body }),
    );
  });

  it("keeps other quote families and escaped apostrophes inside single-quoted strings", () => {
    const body = String.raw`{'text':'O\'Connor says "a}b" // literal', 'path':'C:\\tmp\\'}`;
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual({
      text: 'O\'Connor says "a}b" // literal',
      path: "C:\\tmp\\",
    });
  });

  it.each(["{'text':'O'Connor a}b // literal'}", "{‘text’:‘O’Connor a}b // literal’}"])(
    "keeps unescaped word apostrophes inside quoted strings: %s",
    (body) => {
      expect(extractJsonCandidates(body)).toEqual([body]);
      expect(extractJson(body)).toEqual({
        text: body.includes("’Connor") ? "O’Connor a}b // literal" : "O'Connor a}b // literal",
      });
    },
  );

  it("does not start strings at apostrophes in bracketed prose", () => {
    const text = `[Here's a draft] then {"ok":true}`;
    // Bracketed prose is still a candidate, but only after real-looking data.
    expect(extractJsonCandidates(text)).toEqual(['{"ok":true}', "[Here's a draft]"]);
    expect(extractJson(text, { repair: false })).toEqual({ ok: true });
    expect(extractJson(text)).toEqual({ ok: true });
  });

  it.each([
    { body: "['a'1]", value: ["a", 1] },
    { body: "['a'true]", value: ["a", true] },
    { body: "{'a':'x'next:1}", value: { a: "x", next: 1 } },
  ])("keeps omitted commas after quoted values: $body", ({ body, value }) => {
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual(value);
  });

  it("preserves nested quoted objects as one candidate", () => {
    const body = "{'items':[{'text':'a}b // literal'}, ‘x]y’], 'ok':true}";
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual({ items: [{ text: "a}b // literal" }, "x]y"], ok: true });
  });

  it("ignores quote delimiters inside real comments around single-quoted values", () => {
    const body = `{
      // ‘ ' " } ]
      'url':'https://example.com',
      /* ’ ' " } ] */
      'text':'a}b'
    }`;
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual({ url: "https://example.com", text: "a}b" });
  });

  it("does not close tags on tag text inside single-quoted values", () => {
    const body = "{'text':'a}b </result> inside'}";
    const text = `<result>${body}</result>`;
    expect(extractJsonCandidates(text)).toEqual([body]);
    expect(extractJsonString(text, { tryBareJson: false })).toBe(body);
    expect(extractJson(text)).toEqual({ text: "a}b </result> inside" });
  });

  it("deduplicates complete quoted candidates from tags and fences", () => {
    const body = "{'text':'a}b // literal'}";
    for (const text of [`<result>${body}</result>`, `\`\`\`json\n${body}\n\`\`\``]) {
      expect(extractJsonCandidates(text)).toEqual([body]);
      expect(extractJson(text)).toEqual({ text: "a}b // literal" });
    }
  });

  it("keeps valid double-quoted JSON strict and skips malformed alternate candidates", () => {
    const body = '{"text":"O\'Connor } // literal", "url":"https://example.com"}';
    const text = `{'text':'a}b'} then ${body}`;
    expect(extractJsonCandidates(text)).toEqual(["{'text':'a}b'}", body]);
    expect(extractJson(text, { repair: false })).toEqual({
      text: "O'Connor } // literal",
      url: "https://example.com",
    });
  });

  it("keeps literal smart quotes inside valid ASCII-quoted JSON strings", () => {
    const value = { text: "“a}b” and ‘x]y’ // literal", "“key}”": true };
    const body = JSON.stringify(value);
    for (const text of [body, `<result>${body}</result>`]) {
      expect(extractJsonCandidates(text)).toEqual([body]);
      expect(extractJson(text, { repair: false })).toEqual(value);
    }
  });

  it("ignores trailing prose after JSON", () => {
    const text = `<result>{"a":1}</result>\n\nThanks!`;
    expect(extractJson(text)).toEqual({ a: 1 });
  });

  it("handles whitespace-only input", () => {
    expect(() => extractJson("   \n\n  \t  ")).toThrow(LlmJsonExtractError);
  });
});

describe("extractJsonCandidates", () => {
  it("returns the preferred candidate first, then doc-order alternates", () => {
    const text = `<result>{"a": 1}</result>\n<result>{"a": 2}</result>\n\`\`\`json
{"a": 3}
\`\`\``;
    const cands = extractJsonCandidates(text);
    // Preferred (pickLast=true → last tag) comes first; remaining tag in doc order; then fence.
    expect(cands[0]).toBe('{"a": 2}');
    expect(cands[1]).toBe('{"a": 1}');
    expect(cands[2]).toBe('{"a": 3}');
  });

  it("dedupes identical candidates", () => {
    const text = `<result>{"a":1}</result>\n{"a":1}`;
    const cands = extractJsonCandidates(text);
    expect(cands).toEqual(['{"a":1}']);
  });

  it("recovers a valid bare JSON candidate after an unclosed opener", () => {
    const text = `bad prefix { never closes, then {"ok":true}`;
    expect(extractJsonCandidates(text)).toEqual(['{"ok":true}']);
  });

  it("returns only the outermost bare JSON candidate for nested objects", () => {
    const text = `before {"a":{"b":1},"c":[{"d":2}]} after`;
    expect(extractJsonCandidates(text)).toEqual(['{"a":{"b":1},"c":[{"d":2}]}']);
  });

  it("recovers later strict JSON after an unmatched single quote in bracketed prose", () => {
    const text = `[note: '90s music] then {"ok":true}`;
    expect(extractJsonCandidates(text)).toEqual(["[note: '90s music]", '{"ok":true}']);
    expect(extractJson(text, { repair: false })).toEqual({ ok: true });
  });

  it("keeps earlier and later strict candidates around unmatched alternate quotes", () => {
    const text = `{"example":0} [note: '90s music] then {"ok":true}`;
    expect(extractJsonCandidates(text)).toEqual([
      '{"example":0}',
      "[note: '90s music]",
      '{"ok":true}',
    ]);
    expect(extractJsonWith(text, z.object({ ok: z.literal(true) }), { repair: false })).toEqual({
      ok: true,
    });
  });

  it("passes bare strings with missing end quotes through to repair", () => {
    const body = "{text:'done}";
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual({ text: "done" });
    expect(() => extractJson(body, { repair: false })).toThrow(
      expect.objectContaining({ stage: "parse", extracted: body }),
    );
  });

  it.each(["'", "`", "´", "‘", "’", "“", "”"])(
    "recovers strict JSON after an unmatched %s delimiter",
    (quote) => {
      const prefix = `[note: ${quote}90s music]`;
      const text = `${prefix} then {"ok":true}`;
      expect(extractJsonCandidates(text)).toEqual([prefix, '{"ok":true}']);
      expect(extractJson(text, { repair: false })).toEqual({ ok: true });
      expect(extractJson(`{text:${quote}done}`)).toEqual({ text: "done" });
    },
  );

  it("keeps complete quoted spans while recovering later independent candidates", () => {
    const body = "{'text':'a{b'}";
    const prefix = "[note: '90s music]";
    const text = `${body} ${prefix} then {"ok":true} }`;
    expect(extractJsonCandidates(text)).toEqual([body, prefix, '{"ok":true}']);
    expect(extractJsonWith(text, z.object({ ok: z.literal(true) }), { repair: false })).toEqual({
      ok: true,
    });
  });

  it.each([
    { body: "{items:[1],text:'done}", value: { items: [1], text: "done" } },
    { body: "{meta:{ok:true},text:'done}", value: { meta: { ok: true }, text: "done" } },
    { body: "[[1], 'done]", value: [[1], "done"] },
  ])("prefers a recovered parent over its completed children: $body", ({ body, value }) => {
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual(value);
    expect(() => extractJson(body, { repair: false })).toThrow(
      expect.objectContaining({ stage: "parse", extracted: body }),
    );
  });

  it.each(["[1]", '{"n":1}', "[1] }", "} [1]", "1]", "a}b", '[1] {"x":[2]}'])(
    "preserves strict recovered objects containing JSON-shaped string text: %s",
    (value) => {
      const prefix = "[note: “90s music]";
      const body = JSON.stringify({ text: value, nested: { values: [2, 3] } });
      const text = `${prefix} then ${body}`;
      expect(extractJsonCandidates(text)).toEqual([prefix, body]);
      expect(extractJson(text, { repair: false })).toEqual({
        text: value,
        nested: { values: [2, 3] },
      });
    },
  );

  it("keeps independent candidates ordered while recovering a nested parent", () => {
    const first = '{"example":0}';
    const prefix = "[note: “90s music]";
    const body = '{"text":"[1]"}';
    const last = '{"last":true}';
    const text = `${first} ${prefix} ${body} ${last}`;
    expect(extractJsonCandidates(text)).toEqual([first, prefix, body, last]);
    expect(extractJson(text, { repair: false })).toEqual({ example: 0 });
    expect(extractJsonWith(text, z.object({ text: z.string() }), { repair: false })).toEqual({
      text: "[1]",
    });
    expect(extractJsonWith(text, z.object({ last: z.literal(true) }), { repair: false })).toEqual({
      last: true,
    });
  });

  it.each(["'", "`", "´", "‘", "’", "“", "”"])(
    "recovers strict parents when a literal %s ends a desynchronized string",
    (quote) => {
      const prefix = `[note: ${quote}90s music]`;
      const value = { text: `${quote}]`, nested: { values: [2, 3] } };
      const body = JSON.stringify(value);
      const text = `${prefix} then ${body}`;
      expect(extractJsonCandidates(text)).toEqual([prefix, body]);
      expect(extractJson(text, { repair: false })).toEqual(value);
    },
  );

  it("recovers a complete alternate-quoted parent after unmatched alternate prose", () => {
    const prefix = "[note: '90s music]";
    const body = "{'text':'[1]', 'nested':{'ok':true}}";
    const text = `${prefix} then ${body}`;
    expect(extractJsonCandidates(text)).toEqual([prefix, body]);
    expect(
      extractJsonWith(text, z.object({ text: z.string(), nested: z.object({ ok: z.boolean() }) })),
    ).toEqual({ text: "[1]", nested: { ok: true } });
  });

  it("resynchronizes recovery after a complete string containing a literal ASCII quote", () => {
    const body = `{text:'[1]"'}`;
    const prefix = "[note: '90s music]";
    const text = `${body} ${prefix} then {"ok":true} } ]`;
    expect(extractJsonCandidates(text)).toEqual([body, prefix, '{"ok":true}']);
    expect(extractJson(text)).toEqual({ text: '[1]"' });
    expect(extractJsonWith(text, z.object({ ok: z.literal(true) }), { repair: false })).toEqual({
      ok: true,
    });
  });

  it("keeps a closed repairable candidate opaque to recovery and trailing prose", () => {
    const body = `{'text':'} {"','keep':1}`;
    const text = `${body} Explanation: "}" closes an object.`;
    expect(extractJsonCandidates(text)[0]).toBe(body);
    expect(extractJson(text)).toEqual({ text: '} {"', keep: 1 });
  });

  it("preserves a later strict candidate after an opaque repairable candidate", () => {
    const body = `{'text':'} {"','keep':1}`;
    const strict = '{"ok":true}';
    const text = `${body} then ${strict} Explanation: "}" closes an object.`;
    expect(extractJsonCandidates(text).slice(0, 2)).toEqual([body, strict]);
    expect(extractJson(text)).toEqual({ text: '} {"', keep: 1 });
    expect(extractJson(text, { repair: false })).toEqual({ ok: true });
    expect(extractJsonWith(text, z.object({ ok: z.literal(true) }))).toEqual({ ok: true });
  });

  it("recovers a truncated parent without rescanning a closed child's string content", () => {
    const body = `{child:{text:'} {"',keep:1},tail:'done}`;
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(extractJson(body)).toEqual({ child: { text: '} {"', keep: 1 }, tail: "done" });
    expect(() => extractJson(body, { repair: false })).toThrow(
      expect.objectContaining({ stage: "parse", extracted: body }),
    );
  });

  it("does not protect a desynchronized fragment that needs an opening quote", () => {
    const prefix = "[note: “90s music]";
    const value = { "a[b'": "'a[b", nested: { keep: 1 } };
    const body = JSON.stringify(value);
    const text = `${prefix} then ${body} [note: '90s music]`;
    expect(extractJsonCandidates(text)).toContain(body);
    expect(extractJson(text, { repair: false })).toEqual(value);
  });

  it("keeps deeply mismatched tag bodies as a single candidate", () => {
    const body = `${"[".repeat(1000)}${"}".repeat(1000)}`;
    expect(extractJsonCandidates(`<result>${body}</result>`, { tryBareJson: false })).toEqual([
      body,
    ]);
  });

  it("returns empty array when nothing JSON-like", () => {
    expect(extractJsonCandidates("just prose")).toEqual([]);
  });
});

describe("prose and truncation around the answer", () => {
  it.each([
    ["a closing line inside a tag", '<result>\n{"a":1}\nHope this helps!\n</result>'],
    ["a closing line inside a fence", '```json\n{"a":1}\nLet me know!\n```'],
  ])("does not wrap the answer in an array when followed by %s", (_, text) => {
    expect(extractJson(text)).toEqual({ a: 1 });
    expect(extractJson(text, { tryBareJson: false })).toEqual({ a: 1 });
  });

  it("still joins newline-delimited containers", () => {
    expect(extractJson('<result>{"id":1}\n{"id":2}</result>')).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it.each([
    'Per the docs [1], here you go: {"a":1}',
    '[Thinking] Let me answer.\n{"a":1}',
    'See [the docs](https://example.com). {"a":1}',
  ])("prefers data over earlier bracketed prose: %s", (text) => {
    expect(extractJson(text)).toEqual({ a: 1 });
  });

  it("still returns a bare array answer when there is nothing else", () => {
    expect(extractJson("Answer: [3, 5, 7]")).toEqual([3, 5, 7]);
  });

  it("does not let a URL in braced prose hide later JSON", () => {
    expect(extractJson('Visit {see http://x.com} then {"a":1}')).toEqual({ a: 1 });
  });

  const allowTruncated = { allowTruncated: true };

  it("repairs a tag body cut off before its closing tag when allowed", () => {
    expect(extractJson('Sure. <result>{"a": [1, 2, {"b": "hel', allowTruncated)).toEqual({
      a: [1, 2, { b: "hel" }],
    });
    // The truncated final answer wins over an earlier complete example.
    expect(
      extractJson('<result>{"x":0}</result> now: <result>{"x":1, "y": [', allowTruncated),
    ).toEqual({ x: 1, y: [] });
  });

  it("repairs bare JSON cut off at the end of the text when allowed", () => {
    expect(extractJson('Here: {"a": [1, 2, {"b": "hel', allowTruncated)).toEqual({
      a: [1, 2, { b: "hel" }],
    });
    // The truncated parent is tried before its complete children.
    expect(extractJson('Result: [{"a":1}, {"b":', allowTruncated)).toEqual([{ a: 1 }, { b: null }]);
    // A stray brace in earlier prose does not swallow the answer.
    expect(extractJson('Use f{x for that. Here: {"a": [1, 2', allowTruncated)).toEqual({
      a: [1, 2],
    });
  });

  it("repairs output cut off inside an object key when allowed", () => {
    expect(extractJson('<result>{"a": 1, "b', allowTruncated)).toEqual({ a: 1, b: null });
  });

  it.each([
    [
      "a tag body",
      'Sure. <result>{"score": 8, "reason": "The essay is',
      '{"score": 8, "reason": "The essay is',
    ],
    ["bare JSON", 'Here: {"a": {"b": 1}, "c": [', '{"a": {"b": 1}, "c": ['],
    ["a string answer", '<result>"The answer is', '"The answer is'],
  ])("throws instead of returning %s cut off mid-answer by default", (_, text, extracted) => {
    for (const run of [() => extractJson(text), () => extractJsonWith(text, (x) => x)]) {
      expect(run).toThrow(
        expect.objectContaining({ stage: "extract", truncated: true, extracted }),
      );
    }
    // Inspection APIs still show what is there.
    expect(extractJsonCandidates(text)).toContain(extracted);
  });

  it("does not fall back to an echoed example when the real answer was cut off", () => {
    const Score = z.object({ score: z.number(), reason: z.string() });
    const text =
      'Format: <result>{"score": 0, "reason": "..."}</result>\n' +
      'Answer: <result>{"score": 8, "reason": "The essay is strong because it argu';
    expect(() => extractJsonWith(text, Score)).toThrow(
      expect.objectContaining({ truncated: true }),
    );
    expect(extractJsonWith(text, Score, allowTruncated)).toEqual({
      score: 8,
      reason: "The essay is strong because it argu",
    });
  });

  it("uses complete JSON whose closing tag was eaten by a stop sequence", () => {
    expect(extractJson('Thinking...\n<result>\n{"a": [1, 2]}\n')).toEqual({ a: [1, 2] });
    expect(extractJson("<result>```json\n[1, 2]\n")).toEqual([1, 2]);
    expect(extractJson("<result>42")).toBe(42);
  });

  it("ignores cut-off bare chatter after a complete tagged answer", () => {
    expect(extractJson('<result>{"a":1}</result>\nNext I could add [1, 2')).toEqual({ a: 1 });
  });

  it("does not treat a prose mention of an unclosed tag as truncation", () => {
    expect(extractJson('I will use <result> tags.\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });

  it("does not mistake a stray bracket before the answer for truncated output", () => {
    expect(extractJson('Note [\n{"a":1}\nThanks')).toEqual({ a: 1 });
    expect(extractJson('see [ [\n{"a":1}\nok')).toEqual({ a: 1 });
    expect(extractJson("Ref [1.Hi\n[2]\n")).toEqual([2]);
    expect(extractJson("Set {1 or\n[2]\n")).toEqual([2]);
    // A string cannot span lines, so `['hc` is prose with a stray quote.
    expect(extractJson("x ['hc\n[]\n")).toEqual([]);
  });

  it("keeps empty arrays and number lists ahead of bracketed prose", () => {
    expect(extractJson("- [ ] task\n[]")).toEqual([]);
    expect(extractJson("[Thinking]\n[-5, 8]")).toEqual([-5, 8]);
    expect(extractJson("Answer: [true, false]")).toEqual([true, false]);
    expect(extractJson("As noted [1]: ['apple', 'banana']")).toEqual(["apple", "banana"]);
    expect(extractJson("[Thinking] done\n[1, None, True]")).toEqual([1, null, true]);
    // An apostrophe inside a word is still prose.
    expect(extractJsonCandidates('[Here\'s a draft] {"a":1}')[0]).toBe('{"a":1}');
  });

  it("does not invent a candidate from a lone trailing brace", () => {
    expect(extractJsonCandidates("Here: {")).toEqual([]);
  });

  it("scans many unclosed tag bodies in linear time", () => {
    const text = "<json>{</json>".repeat(20_000);
    const start = performance.now();
    extractJsonCandidates(text, { tryBareJson: false });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("scans many unclosed opening tag prefixes in linear time (no ReDoS)", () => {
    const text = "<result ".repeat(20_000);
    const start = performance.now();
    expect(extractJsonCandidates(text, { tryCodeFence: false, tryBareJson: false })).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("ignores prose mentions and self-closing tags before a real tag match", () => {
    const mentioned =
      'Example {"wrong": true}. I will use <result> tags:\n<result>{"right": true}</result>';
    expect(extractJson(mentioned)).toEqual({ right: true });

    const withClosingInsideString =
      'I will use <result> tags:\n<result>{"msg": "literal </result> inside"}</result>';
    expect(extractJson(withClosingInsideString)).toEqual({ msg: "literal </result> inside" });

    const selfClosing = 'Empty: <result /> then <result>{"right": true}</result>';
    expect(extractJsonCandidates(selfClosing, { tryBareJson: false })).toEqual(['{"right": true}']);
    expect(extractJson(selfClosing)).toEqual({ right: true });

    const unclosedWithBalancedPrefix =
      'Use <result>{} as format, then <result>{"real": 1}</result>';
    expect(extractJsonCandidates(unclosedWithBalancedPrefix, { tryBareJson: false })).toEqual([
      '{"real": 1}',
    ]);
    expect(extractJson(unclosedWithBalancedPrefix)).toEqual({ real: 1 });
  });

  it("does not let an unclosed multiline string in a tag swallow a later tag", () => {
    const text = '<result>"unclosed string\n</result>\n<result>{"a":1}</result>';
    expect(extractJson(text, { tryBareJson: false })).toEqual({ a: 1 });
  });

  it("handles non-ASCII and symbol bracketed prose without hiding later JSON", () => {
    expect(extractJson('[思考中]\n{"a": 1}')).toEqual({ a: 1 });
    expect(extractJson('[참고] {"a": 1}')).toEqual({ a: 1 });
    expect(extractJson('[✓] done\n{"a": 1}')).toEqual({ a: 1 });
    expect(extractJson('[...]\n{"a": 1}')).toEqual({ a: 1 });
  });

  it("handles jsonc/json5/4-backtick fences and ignores non-JSON fences cleanly", () => {
    const withPython = '```python\nx = 1\n```\nHello world\n```json\n{"a": 1}\n```';
    expect(extractJsonCandidates(withPython, { tryBareJson: false })).toEqual(['{"a": 1}']);

    const jsonc = '```jsonc\n{"a": 1 /* comment */}\n```';
    expect(extractJson(jsonc, { tryBareJson: false })).toEqual({ a: 1 });

    const json5 = "```json5\n{a: 1,}\n```";
    expect(extractJson(json5, { tryBareJson: false })).toEqual({ a: 1 });

    const fourTicks = '````json\n{"md": "hello\\n```\\ncode\\n```"}\n````';
    expect(extractJson(fourTicks, { tryBareJson: false })).toEqual({
      md: "hello\n```\ncode\n```",
    });

    const fourTicksLiteralNewline = '````json\n{"md": "hello\n```\ncode\n```"}\n````';
    expect(extractJson(fourTicksLiteralNewline, { tryBareJson: false })).toEqual({
      md: "hello\n```\ncode\n```",
    });
  });

  it("detects truncated code fences even after an earlier example fence", () => {
    const text =
      'Example:\n```json\n{"score": 0}\n```\nAnswer:\n```json\n{"score": 8, "reason": "cut off';
    expect(() => extractJson(text)).toThrow(
      expect.objectContaining({
        stage: "extract",
        truncated: true,
        extracted: '{"score": 8, "reason": "cut off',
      }),
    );
    expect(extractJson(text, allowTruncated)).toEqual({ score: 8, reason: "cut off" });
    expect(extractJson(text, { ...allowTruncated, tryBareJson: false })).toEqual({
      score: 8,
      reason: "cut off",
    });
  });

  it("uses complete JSON in an unclosed fence when closing backticks were eaten by a stop sequence", () => {
    const text = 'Here you go:\n```json\n{"ok": true}\n';
    expect(extractJson(text, { tryBareJson: false })).toEqual({ ok: true });
  });

  it("reports validate stage in extractJsonWith when an earlier candidate failed to parse", () => {
    const text = '<result>{"ok": false}</result>\n<result>not json {</result>';
    const Schema = z.object({ ok: z.literal(true) });
    expect(() => extractJsonWith(text, Schema)).toThrow(
      expect.objectContaining({
        stage: "validate",
        extracted: '{"ok": false}',
      }),
    );
  });

  it("accepts Standard Schema v1 validators directly (valibot / arktype style)", () => {
    const valibotLike: StandardSchemaV1<{ name: string; count: number }> = {
      "~standard": {
        version: 1,
        vendor: "valibot",
        validate(value) {
          if (
            typeof value === "object" &&
            value !== null &&
            "name" in value &&
            typeof value.name === "string" &&
            "count" in value &&
            typeof value.count === "number"
          ) {
            return { value: { name: value.name, count: value.count } };
          }
          return { issues: [{ message: "Expected object", path: [{ key: "count" }] }] };
        },
      },
    };
    const parsed: { name: string; count: number } = extractJsonWith(
      '<result>{"name": "apple", "count": 3}</result>',
      valibotLike,
    );
    expect(parsed).toEqual({ name: "apple", count: 3 });

    // Callable schema like ArkType: must use `~standard.validate`, not the raw function call.
    const arktypeLike: ((v: unknown) => unknown) & StandardSchemaV1<{ ok: true }> = Object.assign(
      (v: unknown) => v,
      {
        "~standard": {
          version: 1 as const,
          vendor: "arktype",
          validate(value: unknown) {
            if (typeof value === "object" && value !== null && "ok" in value && value.ok === true) {
              return { value: { ok: true as const } };
            }
            return { issues: [{ message: "must be true", path: ["ok"] }] };
          },
        },
      },
    );
    expect(extractJsonWith('{"ok": false} {"ok": true}', arktypeLike)).toEqual({ ok: true });
    expect(() => extractJsonWith('{"ok": false}', arktypeLike)).toThrow(
      expect.objectContaining({
        stage: "validate",
        message: expect.stringContaining("ok: must be true"),
      }),
    );

    const asyncSchema: StandardSchemaV1<unknown> = {
      "~standard": {
        version: 1,
        vendor: "async-test",
        validate: async (value) => ({ value }),
      },
    };
    expect(() => extractJsonWith('{"a": 1}', asyncSchema)).toThrow(TypeError);
  });

  it("does not pollute Object.prototype when extracting __proto__ or constructor keys", () => {
    const payload =
      '<result>{"__proto__": {"polluted": true}, "constructor": {"prototype": {"polluted2": 1}}}</result>';
    const parsed = extractJson(payload) as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted2).toBeUndefined();
  });

  it("deprioritizes draft JSON inside thinking/reasoning blocks behind answers outside", () => {
    const fenced =
      '<think>\nDraft:\n```json\n{"score": 0}\n```\n</think>\nFinal:\n```json\n{"score": 87}\n```';
    expect(extractJson(fenced)).toEqual({ score: 87 });

    const bare = '<thinking>Maybe {"score": 0}? No.</thinking>\nAnswer: {"score": 87}';
    expect(extractJson(bare)).toEqual({ score: 87 });

    const tagInReasoning =
      '<reasoning>Format is <result>{"score": 0}</result></reasoning>\n```json\n{"score": 87}\n```';
    expect(extractJson(tagInReasoning)).toEqual({ score: 87 });

    // Abandoned open brace inside a closed thinking block does not mark later JSON as truncated.
    const unclosedInThinking = '<thinking>Consider {"draft": 1?</thinking>\nAnswer: {"final": 2}';
    expect(extractJson(unclosedInThinking)).toEqual({ final: 2 });

    // Falls back to thinking block when nothing exists outside.
    expect(extractJson('<think>The answer is {"only": 1}</think>\nDone!')).toEqual({ only: 1 });

    // Literal thinking tags inside a JSON string are never stripped or deprioritized.
    expect(extractJson('{"tag": "<think>not thinking</think>", "ok": true}')).toEqual({
      tag: "<think>not thinking</think>",
      ok: true,
    });

    // Explicitly configuring a thinking tag name extracts from it normally.
    expect(
      extractJson('<thinking>{"wanted": true}</thinking>\n{"other": false}', {
        tags: ["thinking"],
      }),
    ).toEqual({ wanted: true });

    // Nested thinking blocks stay grouped so draft JSON after an inner close is still deferred.
    expect(
      extractJson(
        '<thinking>outer <thinking>inner</thinking> still {"draft": 0}</thinking>\n{"real": 1}',
      ),
    ).toEqual({ real: 1 });
  });

  it("handles leading comments and code fences before literal closing tags or truncation", () => {
    const commentWithClosingTag =
      '<result>\n// comment\n{"msg": "literal </result> inside"}\n</result>';
    expect(extractJson(commentWithClosingTag, { tryBareJson: false })).toEqual({
      msg: "literal </result> inside",
    });

    const fenceWithClosingTag =
      '<result>\n```json\n{"msg": "literal </result> inside"}\n```\n</result>';
    expect(extractJson(fenceWithClosingTag, { tryBareJson: false })).toEqual({
      msg: "literal </result> inside",
    });

    const truncatedAfterComment = '<result>\n// comment\n{"a": [1, 2';
    expect(() => extractJson(truncatedAfterComment)).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(extractJson(truncatedAfterComment, allowTruncated)).toEqual({ a: [1, 2] });

    const truncatedAfterProse = '<result>\nHere is the JSON:\n{"a": [1, 2';
    expect(() => extractJson(truncatedAfterProse)).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(extractJson(truncatedAfterProse, allowTruncated)).toEqual({ a: [1, 2] });
  });

  it("keeps braces and closing tags inside Python triple-quoted strings intact", () => {
    const bareTriple = 'Here is bare JSON: {"code": """say "a}b" ok"""} done.';
    expect(extractJson(bareTriple)).toEqual({ code: 'say "a}b" ok' });

    const tagTriple = '<result>{"code": """say "</result>" ok"""}</result>';
    expect(extractJson(tagTriple, { tryBareJson: false })).toEqual({
      code: 'say "</result>" ok',
    });
  });

  it("extracts leading JSON even when trailing prose inside a tag ends with a bracket", () => {
    expect(
      extractJson('<result>\n{"a": 1}\nNote: see [1]</result>', { tryBareJson: false }),
    ).toEqual({ a: 1 });

    expect(
      extractJson('Earlier {"wrong": 0}\n<result>\n{"a": 1}\nNote: see {"b": 2}</result>'),
    ).toEqual({ a: 1 });
  });

  it("extracts JSON preceded by prose inside a tag or fence body", () => {
    const leadingProse = '<result>\nHere is the JSON:\n{"a": 1}\n</result>';
    expect(extractJson(leadingProse, { tryBareJson: false })).toEqual({ a: 1 });

    const withEarlierBare =
      'Example: {"wrong": 1}\n<result>\nHere you go:\n{"right": 2}\n</result>';
    expect(extractJson(withEarlierBare)).toEqual({ right: 2 });

    const proseAndFence = '<result>\nHere is the answer:\n```json\n{"a": 1}\n```\n</result>';
    expect(extractJson(proseAndFence, { tryCodeFence: false, tryBareJson: false })).toEqual({
      a: 1,
    });
  });

  it("supports CommonMark tilde code fences (~~~json / ~~~) and ignores non-JSON tilde fences", () => {
    expect(extractJson('Here:\n~~~json\n{"a": 1}\n~~~', { tryBareJson: false })).toEqual({ a: 1 });
    expect(
      extractJson('~~~python\nx = 1\n~~~\nProse\n~~~json\n{"a": 2}\n~~~', { tryBareJson: false }),
    ).toEqual({ a: 2 });
    expect(
      extractJson("<result>~~~json\n{a: 1,}\n~~~</result>", {
        tryCodeFence: false,
        tryBareJson: false,
      }),
    ).toEqual({ a: 1 });
    expect(() => extractJson('~~~json\n{"a": [1, 2', { tryBareJson: false })).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
  });

  it("scans many thinking tag prefixes and tilde fences in linear time", () => {
    for (const evil of [
      "<think ".repeat(20_000),
      `${"<think> ".repeat(20_000)}</think>`,
      "~~~json\n".repeat(20_000),
      `${"a\n".repeat(50_000)}\`\`\`json\n{"ok":true}\n\`\`\``,
    ]) {
      const start = performance.now();
      extractJsonCandidates(evil, { tryBareJson: false });
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });

  it("handles fenced blocks with CommonMark info strings (attributes / filenames)", () => {
    expect(extractJson('```json title="out.json"\n{"a": 1}\n```', { tryBareJson: false })).toEqual({
      a: 1,
    });
    expect(extractJson('```json:result.json\n{"a": 2}\n```', { tryBareJson: false })).toEqual({
      a: 2,
    });
    const withPythonMeta =
      '```python title="a.py"\nx = {"wrong": 1}\n```\nHello\n```json title="b.json"\n{"right": 2}\n```';
    expect(extractJsonCandidates(withPythonMeta, { tryBareJson: false })).toEqual(['{"right": 2}']);
    expect(extractJson(withPythonMeta)).toEqual({ right: 2 });

    expect(extractJson('``` json\n{"a": 3}\n```', { tryBareJson: false })).toEqual({ a: 3 });
    const withSpacedPython = '``` python\nx = 1\n```\nHello\n``` json\n{"a": 4}\n```';
    expect(extractJsonCandidates(withSpacedPython, { tryBareJson: false })).toEqual(['{"a": 4}']);
  });

  it("detects truncated bare arrays starting with Python literals, leading plus, or leading decimals", () => {
    for (const [text, expected] of [
      ["Here: [True, False", [true, false]],
      ["Here: [None, 1", [null, 1]],
      ["Here: [+42, 1", [42, 1]],
      ["Here: [.5, 1", [0.5, 1]],
    ] as const) {
      expect(() => extractJson(text)).toThrow(
        expect.objectContaining({ stage: "extract", truncated: true }),
      );
      expect(extractJson(text, allowTruncated)).toEqual(expected);
    }
  });

  it("reports the preferred candidate when all candidates fail JSON.parse in extractJson", () => {
    expect(() => extractJson("<result>{bad}</result> [Thinking]", { repair: false })).toThrow(
      expect.objectContaining({
        stage: "parse",
        extracted: "{bad}",
      }),
    );
  });

  it("handles zero-width spaces around tagged JSON containing a literal closing tag", () => {
    expect(
      extractJson('<result>\u200b{"msg": "</result>"}\u200b</result>', { tryBareJson: false }),
    ).toEqual({ msg: "</result>" });
  });

  it("detects truncation when an unclosed tag has leading prose before a cut-off fence", () => {
    const cutWithExample =
      '<result>{"score": 0}</result>\n<result>\nHere:\n```json\n{"score": 8, "text": "cut';
    expect(() => extractJson(cutWithExample)).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(
      extractJson(cutWithExample, {
        allowTruncated: true,
        tryCodeFence: false,
        tryBareJson: false,
      }),
    ).toEqual({ score: 8, text: "cut" });
  });

  it("ignores quoted thinking-tag mentions inside an active thinking block", () => {
    const quotedClose =
      '<thinking>Never output "</thinking>" directly. Draft: {"wrong": 1}</thinking>\n{"real": 2}';
    expect(extractJson(quotedClose)).toEqual({ real: 2 });

    const quotedOpen =
      '<thinking>Draft: {"wrong": 1}. Remember to use "<thinking>" carefully.</thinking>\n{"real": 2}';
    expect(extractJson(quotedOpen)).toEqual({ real: 2 });
  });

  it("accepts readonly tag tuples (as const) in ExtractOptions", () => {
    const tags = ["answer", "final"] as const;
    expect(extractJson('<final>{"ok": true}</final>', { tags })).toEqual({ ok: true });
  });

  it("does not let an empty tag mask a subsequent truncated code fence", () => {
    const emptyTagThenCutFence =
      '<result>   </result>\nExample:\n```json\n{"score": 0}\n```\nAnswer:\n```json\n{"score": 8, "reason": "cut off';
    expect(() => extractJson(emptyTagThenCutFence)).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(extractJson(emptyTagThenCutFence, { allowTruncated: true })).toEqual({
      score: 8,
      reason: "cut off",
    });
  });

  it("handles prompt-prefilled </think> blocks and stray mid-line <think> mentions", () => {
    // DeepSeek-R1 / QwQ templates prefill `<think>\n` so output only has `</think>`.
    expect(extractJson('Let me think.\nDraft: {"score": 0}\n</think>\n{"score": 9}')).toEqual({
      score: 9,
    });
    expect(
      extractJson(
        'Let me think.\n```json\n{"score": 0}\n```\n</think>\n```json\n{"score": 9}\n```',
      ),
    ).toEqual({ score: 9 });
    // Still falls back inside prefilled thinking block if nothing follows `</think>`.
    expect(extractJson('Draft: {"only": 1}\n</think>\nDone.')).toEqual({ only: 1 });
    // Literal `</think>` inside a JSON string does not treat earlier JSON as thinking.
    expect(extractJson('{"first": 1}\n{"html": "close with </think> tag"}')).toEqual({ first: 1 });

    // Unclosed mid-line prose `<think>` inside a real `<think>...</think>` block does not expose earlier drafts.
    expect(
      extractJson('<think>\nDraft: {"wrong": 1}. I should <think> harder.\n</think>\n{"real": 2}'),
    ).toEqual({ real: 2 });
    // Unclosed mid-line prose `<think>` before a real `<think>...</think>` block does not swallow JSON between them.
    expect(
      extractJson(
        'I will <think> about it.\n{"real": 1}\n<think>Draft: {"wrong": 2}</think>\n{"final": 3}',
      ),
    ).toEqual({ real: 1 });
  });

  it("detects truncated JSONC containers with leading comments and Python-prefixed arrays", () => {
    expect(() => extractJson('{\n  // generated\n  "score": 8, "reason": "cut')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(() => extractJson('[\n  /* items */\n  {"id": 1, "name": "cut')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(() => extractJson('[r"C:\\Users\\alice')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(extractJsonCandidates("Items: [b'hello', b'world'] and {\"other\": 1}")).toEqual([
      "[b'hello', b'world']",
      '{"other": 1}',
    ]);
  });

  it("reports the preferred primitive candidate when all primitives fail validation", () => {
    expect(() =>
      extractJsonWith("<result>42</result> <result>99</result>", () => {
        throw new Error("expected object");
      }),
    ).toThrow(
      expect.objectContaining({
        stage: "validate",
        extracted: "99",
      }),
    );
  });

  it("handles many unclosed brackets before closed containers in linear time", () => {
    const evil = `${'[{"a":1} '.repeat(15_000)}x`;
    const start = performance.now();
    const candidates = extractJsonCandidates(evil, { tryCodeFence: false });
    expect(candidates.length).toBeGreaterThan(0);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("extracts bare JSON containing JS regex literals with brackets or quotes in linear time", () => {
    expect(extractJson('Config: {"re": /}/g, "ok": true}')).toEqual({ re: "/}/g", ok: true });
    expect(extractJson('Config: {"re": /[\'"]/g, "ok": true}')).toEqual({
      re: "/['\"]/g",
      ok: true,
    });
    expect(extractJson('Config: {"re": /[/]/g, "path": /usr/local/bin, "ok": true}')).toEqual({
      re: "/[/]/g",
      path: "/usr/local/bin",
      ok: true,
    });

    // Adversarial unclosed regex character classes on one line must stay linear.
    const evilRegex = `{${":/[".repeat(20_000)}`;
    const start = performance.now();
    extractJsonCandidates(evilRegex, { tryCodeFence: false });
    expect(performance.now() - start).toBeLessThan(500);
  });

  it("handles Python # comments in bare JSON, truncation checks, and before literal closing tags", () => {
    expect(extractJson('Result:\n{\n  # note: close } later\n  "ok": True\n}')).toEqual({
      ok: true,
    });
    expect(extractJson('Result:\n{\n  # say "hi\n  "ok": True\n}')).toEqual({ ok: true });
    expect(extractJson('<result>\n# comment\n{"msg": "</result>"}\n</result>')).toEqual({
      msg: "</result>",
    });
    expect(() => extractJson('{\n  # generated\n  "score": 8, "reason": "cut')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    // Unquoted hex colors and C# remain untouched.
    expect(extractJson("{color: #ff0000, lang: C# 12}")).toEqual({
      color: "#ff0000",
      lang: "C# 12",
    });
  });

  it("isolates abandoned unclosed constructs inside closed thinking blocks from the final answer", () => {
    // Unclosed code fence inside `<think>` must not swallow or merge with a later fence or bare JSON.
    expect(
      extractJson('<think>\nDraft:\n```json\n{"a": 1\n</think>\nFinal:\n```json\n{"b": 2}\n```'),
    ).toEqual({ b: 2 });
    expect(extractJson('<think>\nDraft:\n```json\n{"a": 1\n</think>\nFinal: {"b": 2}')).toEqual({
      b: 2,
    });
    expect(
      extractJson('<think>\n```python\nx = 1\n</think>\n```json\n{"b": 2}\n```', {
        tryBareJson: false,
      }),
    ).toEqual({ b: 2 });

    // Unclosed strings, triple quotes, block comments, and tags inside `<think>` must not leak out.
    expect(extractJson('<think>\nDraft: {"a": "unclosed\n</think>\nFinal: {"b": 2}')).toEqual({
      b: 2,
    });
    expect(extractJson('<think>\nDraft: {"a": """unclosed\n</think>\nFinal: {"b": 2}')).toEqual({
      b: 2,
    });
    expect(extractJson('<think>\nDraft: {/* comment\n</think>\nFinal: {"b": 2}')).toEqual({ b: 2 });
    expect(extractJson('<think>Consider <result>{"wrong": 0}</think>\nFinal: {"real": 1}')).toEqual(
      { real: 1 },
    );

    // Literal thinking tags inside single- or double-quoted JSON strings are never stripped.
    expect(extractJson("{'tag': '<think>not thinking</think>', 'ok': True}")).toEqual({
      tag: "<think>not thinking</think>",
      ok: true,
    });
  });

  it("demotes Markdown links and images containing colons or quotes behind real JSON", () => {
    expect(
      extractJson('See [Note: important](https://example.com) for details: {"ok": true}'),
    ).toEqual({ ok: true });
    expect(extractJson('![Diagram: "v1"](https://example.com/a.png)\n{"ok": true}')).toEqual({
      ok: true,
    });
    expect(
      extractJson('<result>See [RFC: JSON](https://example.com)\n{"ok": true}</result>'),
    ).toEqual({ ok: true });
    // Still available as a fallback when no other JSON exists.
    expect(extractJson('["a", "b"](note)')).toEqual(["a", "b"]);
  });

  it("supports mid-line spaced JSON fences and truncated non-ASCII unquoted keys", () => {
    expect(
      extractJson('Here is the JSON: ``` json\n{"a": 1}\n```', { tryBareJson: false }),
    ).toEqual({ a: 1 });
    expect(() => extractJson('{名前: "太')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
  });

  it("throws TypeError immediately when extractJsonWith receives an invalid validator", () => {
    expect(() => extractJsonWith('{"ok": true}', {} as unknown as (v: unknown) => unknown)).toThrow(
      TypeError,
    );
    expect(() =>
      extractJsonWith("no json at all", null as unknown as (v: unknown) => unknown),
    ).toThrow(TypeError);
  });

  it("does not let an earlier unclosed tag mention outrank a later closed tag of another name", () => {
    const proseMentionBeforeOutput =
      'Skip <result> tags (like {"ex": 0}) and use <output>:\n<output>{"score": 8}</output>\nDone.';
    expect(extractJson(proseMentionBeforeOutput)).toEqual({ score: 8 });
    expect(extractJson(proseMentionBeforeOutput, { pickLast: false })).toEqual({ score: 8 });
    expect(
      extractJsonString('Note: skip <result> tags.\n<output>{"score": 8}</output>\nDone.'),
    ).toBe('{"score": 8}');
    // An unclosed tag AFTER a closed tag still wins (stop sequence or truncation).
    expect(extractJson('<result>{"ex": 0}</result>\n<output>{"real": 1}')).toEqual({ real: 1 });
    expect(() => extractJson('<result>{"ex": 0}</result>\n<output>{"real": 1, "x": "cut')).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
  });

  it("detects and recovers truncated HTML-entity-encoded bare JSON", () => {
    const cutHtml = "Output: {&quot;a&quot;: &quot;cut";
    expect(() => extractJson(cutHtml)).toThrow(
      expect.objectContaining({ stage: "extract", truncated: true }),
    );
    expect(extractJson(cutHtml, { allowTruncated: true })).toEqual({ a: "cut" });
  });

  it("detects truncation when an unclosed tag or fence has an earlier example before a cut-off answer", () => {
    for (const input of [
      '<result>\nEx: {"a": 0}\nAns: {"a": 1, "x": "cut',
      '```json\nEx: {"a": 0}\nAns: {"a": 1, "x": "cut',
      '<result>\nEx:\n```json\n{"a": 0}\n```\nAns:\n```json\n{"a": 1, "x": "cut',
      '<result>\n```python\nx = 1\n```\nAns: {"a": 1, "x": "cut',
    ]) {
      expect(() => extractJson(input)).toThrow(
        expect.objectContaining({ stage: "extract", truncated: true }),
      );
      expect(extractJson(input, { allowTruncated: true })).toEqual({ a: 1, x: "cut" });
    }
  });
});
