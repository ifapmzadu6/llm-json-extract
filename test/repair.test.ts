import { describe, expect, it } from "vitest";
import { extractJson, extractJsonCandidates } from "../src/index.js";
import { repairJson } from "../src/repair.js";

describe("quoted strings containing comment markers", () => {
  it.each([
    { name: "double", open: '"', close: '"' },
    { name: "single", open: "'", close: "'" },
    { name: "backtick", open: "`", close: "`" },
    { name: "acute", open: "´", close: "´" },
    { name: "smart single", open: "‘", close: "’" },
    { name: "right single", open: "’", close: "’" },
    { name: "smart double", open: "“", close: "”" },
    { name: "right double", open: "”", close: "”" },
    { name: "HTML double", open: "&quot;", close: "&quot;" },
    { name: "HTML single", open: "&#39;", close: "&#39;" },
  ])("preserves bracket/comment text inside $name quotes", ({ open, close }) => {
    const value = "before } // https://example.com [literal]";
    const body = `{text:${open}${value}${close}}`;
    expect(JSON.parse(repairJson(body))).toEqual({ text: value });
    expect(extractJson(`<result>${body}</result>`, { tryBareJson: false })).toEqual({
      text: value,
    });
  });

  it.each(["a] /* literal", "a} /* literal */ // still literal"])(
    "preserves block-comment markers inside a closed string: %s",
    (value) => {
      expect(JSON.parse(repairJson(`{text:'${value}'}`))).toEqual({ text: value });
    },
  );

  it("preserves escaped apostrophes and quotes after comment markers", () => {
    const body = String.raw`{'text':'O\'Connor } // say \'hello\''}`;
    expect(JSON.parse(repairJson(body))).toEqual({ text: "O'Connor } // say 'hello'" });
    expect(extractJson(body)).toEqual({ text: "O'Connor } // say 'hello'" });
    const value = 'a} // say "hi" then \\';
    expect(JSON.parse(repairJson(`{text:${JSON.stringify(value)}}`))).toEqual({ text: value });
  });

  it("preserves strings whose boundary quotes are escaped", () => {
    const body = String.raw`{\"text\":\"a} // literal\"}`;
    expect(JSON.parse(repairJson(body))).toEqual({ text: "a} // literal" });
  });

  it.each(["\n", "\r", "\r\n"])("preserves literal newlines inside strings: %j", (newline) => {
    const value = `a} // literal${newline}b] /* literal`;
    expect(JSON.parse(repairJson(`{text:'${value}'}`))).toEqual({ text: value });
  });

  it("removes real comments outside closed strings without changing their contents", () => {
    const body = String.raw`{
      // outside ' " ] } \uZZZZ
      text:'a} // literal', /* outside ‘ ] } \uZZZZ */
      url:'https://example.com'
    } // trailing ' " \uZZZZ`;
    expect(JSON.parse(repairJson(body))).toEqual({
      text: "a} // literal",
      url: "https://example.com",
    });
  });

  it.each([
    "{text:'done}",
    "{text:'done} // outside comment",
    "{text:'done} /* outside comment */",
    "{text:'done} // outside comment with 'quoted' text",
    String.raw`{text:'done} // escaped quote \' and invalid escape \uZZZZ`,
  ])("keeps truncated string repair with a trailing container closer: %s", (body) => {
    expect(JSON.parse(repairJson(body))).toEqual({ text: "done" });
  });

  it("rejects invalid Unicode escapes inside a closed string", () => {
    expect(() => repairJson(String.raw`{text:'a} // literal \uZZZZ'}`)).toThrow(SyntaxError);
  });

  it("preserves comment text before a closing quote followed by an omitted comma", () => {
    expect(JSON.parse(repairJson("{text:'a} // literal' next:1}"))).toEqual({
      text: "a} // literal",
      next: 1,
    });
  });

  it("preserves a top-level quoted string containing bracket/comment text", () => {
    expect(JSON.parse(repairJson("'a} // literal'"))).toBe("a} // literal");
  });

  it("preserves a closed string even when the outer container is truncated", () => {
    expect(JSON.parse(repairJson("{text:'a} // literal'"))).toEqual({ text: "a} // literal" });
  });

  it("keeps many bracket/comment sequences without repeatedly rescanning the suffix", () => {
    const value = "a} // literal ".repeat(10_000);
    const start = performance.now();
    expect(JSON.parse(repairJson(`{text:'${value}'}`))).toEqual({ text: value });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("rejects many speculative quotes without repeatedly scanning the same line comment", () => {
    const body = `{text:'a} /* ${"b'//".repeat(8_000)}\nx`;
    const start = performance.now();
    expect(JSON.parse(repairJson(body))).toEqual({ text: "a" });
    expect(extractJson(`<result>${body}</result>`, { tryBareJson: false })).toEqual({ text: "a" });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("reuses the rejected boundary after a shared comment and long bare word", () => {
    const body = `{text:'a} /* ${"b'//".repeat(2_000)}\n// another line\n${" ".repeat(20_000)}${"x".repeat(20_000)}`;
    const start = performance.now();
    expect(JSON.parse(repairJson(body))).toEqual({ text: "a" });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("bounds raw and strict extraction when literal comments share a later newline", () => {
    const body = `{text:'${"a} // ".repeat(8_000)}\nx "end"'}`;
    const text = `${body} then {"ok":true}`;
    const start = performance.now();
    expect(extractJsonCandidates(text)).toEqual([body, '{"ok":true}']);
    expect(extractJson(text, { repair: false })).toEqual({ ok: true });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("reuses an end quote shared by lookahead from many complete strings", () => {
    const count = 3_000;
    const body = `[${"'a} // x' abc ".repeat(count)}'end "quoted"']`;
    // Each bare word runs into the next quote, so (as in jsonrepair) the
    // inner quotes are unescaped content of a single string.
    const expected = [body.slice(2, -2)];
    const start = performance.now();
    expect(JSON.parse(repairJson(body))).toEqual(expected);
    expect(extractJsonCandidates(body)).toEqual([body]);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it.each(["/* */", "/**/", "/*/ */", "/* /*/", "\u200b/* */\u180e"])(
    "keeps comment-prefix lookup semantics at overlapping tokens: %j",
    (comment) => {
      expect(JSON.parse(repairJson(`{text:'a} // literal'${comment}}`))).toEqual({
        text: "a} // literal",
      });
    },
  );
});

describe("jsonrepair-compatible quote handling", () => {
  it("only closes an ASCII-quoted string with the same ASCII quote", () => {
    expect(JSON.parse(repairJson("{'cmd': 'run `ls`'}"))).toEqual({ cmd: "run `ls`" });
    expect(JSON.parse(repairJson("{'text': 'it’s fine'}"))).toEqual({ text: "it’s fine" });
    expect(JSON.parse(repairJson('{"text": "say “hi” ok"}'))).toEqual({ text: "say “hi” ok" });
    expect(extractJsonCandidates("Use {'cmd': 'run `ls`'} now")).toEqual(["{'cmd': 'run `ls`'}"]);
  });

  it("treats a quote followed by a word that runs into another quote as content", () => {
    expect(JSON.parse(repairJson('{"q": "he said "hi" ok", "b": 1}'))).toEqual({
      q: 'he said "hi" ok',
      b: 1,
    });
  });

  it("still recognizes a missing comma before an unquoted value", () => {
    expect(JSON.parse(repairJson("['x' abc]"))).toEqual(["x", "abc"]);
  });

  it("does not join a trailing prose line as a newline-delimited value", () => {
    expect(() => repairJson('{"a":1}\nHope this helps!')).toThrow(SyntaxError);
    expect(() => repairJson('Note\n{"a":1}')).toThrow(SyntaxError);
  });

  it("repairs numbers with leading plus signs and leading decimal points", () => {
    expect(JSON.parse(repairJson('{"delta": +42, "pos": +.5, "frac": .5, "neg": -.5}'))).toEqual({
      delta: 42,
      pos: 0.5,
      frac: 0.5,
      neg: -0.5,
    });
    expect(JSON.parse(repairJson('{"code": +0123, "ver": .5.1}'))).toEqual({
      code: "+0123",
      ver: ".5.1",
    });
  });

  it("keeps '+' and parentheses inside unquoted values while preserving function wrappers", () => {
    expect(
      JSON.parse(
        repairJson("{url: https://example.com/a+b, note: say hello (world), id: ObjectId(abc)}"),
      ),
    ).toEqual({
      url: "https://example.com/a+b",
      note: "say hello (world)",
      id: "abc",
    });
  });

  it("treats unescaped quotes around digits inside strings as content", () => {
    expect(JSON.parse(repairJson('{"text": "version "2" released", "ok": true}'))).toEqual({
      text: 'version "2" released',
      ok: true,
    });
    expect(JSON.parse(repairJson('{"text": "She is "100%" sure"}'))).toEqual({
      text: 'She is "100%" sure',
    });
  });

  it("caches closing-quote boundary checks across shared comments in linear time", () => {
    const cases = [
      `{"a":"${'"/*'.repeat(5_000)}*/${"a".repeat(20_000)}"}`,
      `{"a":"${'"//'.repeat(5_000)}\n${"a".repeat(20_000)}"}`,
      `{"a":"${'" /*'.repeat(5_000)}*/ ${"a".repeat(20_000)}"}`,
      `{"a":"${'"/*'.repeat(300)}*/${"a".repeat(100_000)}"}`,
    ];
    for (const body of cases) {
      const start = performance.now();
      expect(() => JSON.parse(repairJson(body))).not.toThrow();
      expect(performance.now() - start).toBeLessThan(1_000);
    }
  });

  it("caps nesting depth cleanly with SyntaxError instead of blowing the call stack", () => {
    expect(() => repairJson("[".repeat(5_000))).toThrow(SyntaxError);
    expect(() => repairJson('{"a":'.repeat(5_000))).toThrow(SyntaxError);
    expect(() => repairJson(`${"a(".repeat(5_000)}1${")".repeat(5_000)}`)).toThrow(SyntaxError);
  });

  it("repairs ES6 \\u{...} code point escapes, \\xNN hex escapes, and `new Constructor(...)` wrappers", () => {
    expect(JSON.parse(repairJson(String.raw`{"emoji": "\u{1F600}", "ascii": "\u{41}"}`))).toEqual({
      emoji: "😀",
      ascii: "A",
    });
    expect(() => repairJson(String.raw`{"bad": "\u{110000}"}`)).toThrow(SyntaxError);
    expect(() => repairJson(String.raw`{"bad": "\u{}"}`)).toThrow(SyntaxError);
    expect(JSON.parse(repairJson(String.raw`{"s": "\x41\x27B", "lit": "\xyz"}`))).toEqual({
      s: "A'B",
      lit: "xyz",
    });
    expect(JSON.parse(repairJson('{d: new Date("2026-01-01"), label: new feature}'))).toEqual({
      d: "2026-01-01",
      label: "new feature",
    });
  });

  it("repairs Python-style triple-quoted strings (\"\"\"...\"\"\" and '''...''')", () => {
    expect(JSON.parse(repairJson('{"code": """hello\nworld"""}'))).toEqual({
      code: "hello\nworld",
    });
    expect(JSON.parse(repairJson("{'code': '''hello\nworld'''}"))).toEqual({
      code: "hello\nworld",
    });
    expect(JSON.parse(repairJson('{"q": """say "hi" ok""""}'))).toEqual({
      q: 'say "hi" ok"',
    });
    expect(JSON.parse(repairJson('{"empty": """"""}'))).toEqual({ empty: "" });
  });

  it("repairs JS regex literals with flags and unquoted Unix paths without corrupting adjacent fields", () => {
    expect(
      JSON.parse(repairJson("{pattern: /[a-z]{1,3}/gi, slashClass: /[a/b]+/i, ok: true}")),
    ).toEqual({
      pattern: "/[a-z]{1,3}/gi",
      slashClass: "/[a/b]+/i",
      ok: true,
    });
    expect(JSON.parse(repairJson("{path: /usr/local/bin, root: /, ok: true}"))).toEqual({
      path: "/usr/local/bin",
      root: "/",
      ok: true,
    });
  });

  it("repairs extra object commas, slashes in unquoted keys, and \\0 / \\v escapes", () => {
    expect(JSON.parse(repairJson("{,,a: 1,, b: 2,,}"))).toEqual({ a: 1, b: 2 });
    expect(JSON.parse(repairJson("{a/b: 1, c/*comment*/: 2}"))).toEqual({ "a/b": 1, c: 2 });
    expect(JSON.parse(repairJson(String.raw`{"a": "x\0y", "b": "x\vy"}`))).toEqual({
      a: "x\0y",
      b: "x\vy",
    });
  });

  it("repairs Python raw, byte, unicode, and format string prefixes", () => {
    expect(
      JSON.parse(repairJson(String.raw`{path: r"C:\Users\foo", regex: r"\d+\s+", data: b"abc"}`)),
    ).toEqual({
      path: "C:\\Users\\foo",
      regex: "\\d+\\s+",
      data: "abc",
    });
    expect(
      JSON.parse(
        repairJson(String.raw`{triple: rb"""line\n1""", concat: r"C:\a" + r"\b", trail: r"x\\"}`),
      ),
    ).toEqual({
      triple: "line\\n1",
      concat: "C:\\a\\b",
      trail: "x\\\\",
    });
    expect(
      JSON.parse(repairJson(String.raw`{u"name": u"Ada", b"ok": True, p: "C:\\a" + r"\b"}`)),
    ).toEqual({
      name: "Ada",
      ok: true,
      p: "C:\\a\\b",
    });
    expect(JSON.parse(repairJson("``` json\n{a: 1,}\n```"))).toEqual({ a: 1 });
    expect(JSON.parse(repairJson('```json title="out.json"\n{a: 2,}\n```'))).toEqual({ a: 2 });

    // Long raw-string concatenation chains must stay iterative and linear (no recursion/O(n^2)).
    const chain = `${'r"a"+'.repeat(10_000)}r"a"`;
    const start = performance.now();
    expect(JSON.parse(repairJson(`{s: ${chain}}`))).toEqual({ s: "a".repeat(10_001) });
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("joins single-line comma-separated root containers without wrapping trailing prose", () => {
    expect(JSON.parse(repairJson('{"a": 1}, {"a": 2}, {"a": 3},'))).toEqual([
      { a: 1 },
      { a: 2 },
      { a: 3 },
    ]);
    expect(() => repairJson('{"a": 1}, hope this helps!')).toThrow(SyntaxError);
  });

  it("handles + and leading-dot numbers after omitted colons/commas and zero-padded ES6 escapes", () => {
    expect(JSON.parse(repairJson('{"a" +1, "b" .5, "c" +.25}'))).toEqual({
      a: 1,
      b: 0.5,
      c: 0.25,
    });
    expect(JSON.parse(repairJson('["hello" .5, "world" +2]'))).toEqual(["hello", 0.5, "world", 2]);
    expect(JSON.parse(repairJson('{"letter": "\\u{0000041}", "emoji": "\\u{001F600}"}'))).toEqual({
      letter: "A",
      emoji: "😀",
    });
  });

  it("handles dotted constructor/function calls, Python tuples, and # comments safely", () => {
    expect(
      JSON.parse(
        repairJson(
          '{"id": bson.ObjectId("507f1f77bcf86cd799439011"), "id2": new bson.ObjectId("abc"), "wrapped": Object.freeze({"ok": true})}',
        ),
      ),
    ).toEqual({
      id: "507f1f77bcf86cd799439011",
      id2: "abc",
      wrapped: { ok: true },
    });
    expect(
      JSON.parse(
        repairJson(
          '{"coords": (10, 20), "single": (42,), "empty": (), "nested": ((1, 2), (3, 4)), "grouped": (42), "note": (optional) value, "tag": (optional)}',
        ),
      ),
    ).toEqual({
      coords: [10, 20],
      single: [42],
      empty: [],
      nested: [
        [1, 2],
        [3, 4],
      ],
      grouped: 42,
      note: "(optional) value",
      tag: "(optional)",
    });
    expect(JSON.parse(repairJson('({"ok": true})'))).toEqual({ ok: true });
    expect(() => repairJson("(".repeat(5_000))).toThrow(SyntaxError);

    expect(
      JSON.parse(
        repairJson(
          '# header\n{\n  # user info\n  "name": "Ada" # given name\n  "tags": [\n    # primary\n    "admin", # role\n  ],\n  "colors": [#ff0000, #00ff00],\n  "color": #ff0000,\n  "text": "use "foo" # bar",\n  "ok": True # done\n}\n# footer',
        ),
      ),
    ).toEqual({
      name: "Ada",
      tags: ["admin"],
      colors: ["#ff0000", "#00ff00"],
      color: "#ff0000",
      text: 'use "foo" # bar',
      ok: true,
    });
  });

  it("handles zero-argument and multi-argument constructor/function calls", () => {
    expect(
      JSON.parse(
        repairJson(
          '{"d": new Date(2025, 0, 1), "dt": datetime.datetime(2025, 1, 15, 10, 30), "emptyObj": dict(), "emptyList": set(), "now": new Date()}',
        ),
      ),
    ).toEqual({
      d: [2025, 0, 1],
      dt: [2025, 1, 15, 10, 30],
      emptyObj: {},
      emptyList: [],
      now: null,
    });
  });

  it("handles non-ASCII unquoted keys, omitted commas, and prose parentheses cleanly", () => {
    expect(JSON.parse(repairJson('{"a": "hi" 名前: "太郎"}'))).toEqual({
      a: "hi",
      名前: "太郎",
    });
    expect(JSON.parse(repairJson('["a" 東京]'))).toEqual(["a", "東京"]);
    expect(JSON.parse(repairJson('{"text": "彼は "こんにちは" と言った", "ok": true}'))).toEqual({
      text: '彼は "こんにちは" と言った',
      ok: true,
    });
    expect(JSON.parse(repairJson("{note: 説明(補足), ok: true}"))).toEqual({
      note: "説明(補足)",
      ok: true,
    });
  });

  it("keeps single quotes inside backtick template literals and drops truncated \\x escapes", () => {
    expect(
      JSON.parse(repairJson("{msg: `say \"hi\" and 'bye'`, sql: `WHERE name = 'Ada'`, ok: true}")),
    ).toEqual({
      msg: `say "hi" and 'bye'`,
      sql: "WHERE name = 'Ada'",
      ok: true,
    });
    expect(extractJson("Output: {cmd: `echo 'hello'`, users: `users' list`, ok: true}")).toEqual({
      cmd: "echo 'hello'",
      users: "users' list",
      ok: true,
    });
    expect(JSON.parse(repairJson('{"s": "hi\\x4'))).toEqual({ s: "hi" });
    expect(JSON.parse(repairJson('{"s": "hi\\x41"}'))).toEqual({ s: "hiA" });
  });

  it("preserves unquoted values starting with digits/keywords followed by :, /, +, or parens", () => {
    expect(
      JSON.parse(
        repairJson(
          "{time: 12:30:00, ratio: 16:9, date: 2025/01/15, frac: 1/2, age: 18+, item: 10(a), mode: true/false, alt: None/N/A}",
        ),
      ),
    ).toEqual({
      time: "12:30:00",
      ratio: "16:9",
      date: "2025/01/15",
      frac: "1/2",
      age: "18+",
      item: "10(a)",
      mode: "true/false",
      alt: "None/N/A",
    });
    // Adjacent comments and parenthesized numbers still parse as numbers/booleans.
    expect(JSON.parse(repairJson("{a: 1/*c*/, b: true//c\n, c: (1, 2)}"))).toEqual({
      a: 1,
      b: true,
      c: [1, 2],
    });
    // Unquoted values stop before inline `# comment` without touching `#123` or `C# 12`.
    expect(
      JSON.parse(
        repairJson("{env: prod # production\n, issue: see #123, lang: C# 12, color: #ff0000}"),
      ),
    ).toEqual({
      env: "prod",
      issue: "see #123",
      lang: "C# 12",
      color: "#ff0000",
    });
  });

  it("unwraps parenthesized calls/raw strings/regexes while preserving call-like prose phrases", () => {
    expect(
      JSON.parse(
        repairJson(
          String.raw`{"id": (ObjectId("abc")), "p": (r"C:\foo"), "re": (/foo/g), "note": item(1) and more, "ref": sec(2) details, "avail": new item(1) available}`,
        ),
      ),
    ).toEqual({
      id: "abc",
      p: "C:\\foo",
      re: "/foo/g",
      note: "item(1) and more",
      ref: "sec(2) details",
      avail: "new item(1) available",
    });
  });
});
