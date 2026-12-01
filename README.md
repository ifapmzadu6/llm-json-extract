```text
  _ _                 _                                 _                  _
 | | |_ __ ___       (_)___  ___  _ __         _____  _| |_ _ __ __ _  ___| |_
 | | | '_ ` _ \ _____| / __|/ _ \| '_ \ _____ / _ \ \/ / __| '__/ _` |/ __| __|
 | | | | | | | |_____| \__ \ (_) | | | |_____|  __/>  <| |_| | | (_| | (__| |_
 |_|_|_| |_| |_|    _/ |___/\___/|_| |_|      \___/_/\_\\__|_|  \__,_|\___|\__|
                   |__/
       reasoning · prose · almost-JSON  ──▶  { clean, typed JSON }  ✓
```

<div align="center">

**Get clean, validated JSON out of any LLM response — even when the model rambles.**

[![npm version](https://img.shields.io/npm/v/llm-json-extract.svg)](https://www.npmjs.com/package/llm-json-extract)
[![CI](https://github.com/ifapmzadu6/llm-json-extract/actions/workflows/ci.yml/badge.svg)](https://github.com/ifapmzadu6/llm-json-extract/actions/workflows/ci.yml)
[![npm downloads](https://img.shields.io/npm/dm/llm-json-extract.svg)](https://www.npmjs.com/package/llm-json-extract)
[![bundle size](https://img.shields.io/bundlejs/size/llm-json-extract?label=min%2Bgzip)](https://bundlejs.com/?q=llm-json-extract)
[![types](https://img.shields.io/npm/types/llm-json-extract.svg)](https://www.npmjs.com/package/llm-json-extract)
[![license](https://img.shields.io/npm/l/llm-json-extract.svg)](./LICENSE)

</div>

You ask a model for JSON. It gives you *this*:

```text
Sure! Let me think about this.

<thinking>The user wants three fruits with prices...</thinking>

Here's the data you asked for:

<result>
{
  "items": ['apple', 'banana', 'cherry'],  // single quotes + a comment
  "count": 3,                              // ...and a trailing comma
}
</result>

Hope that helps! Let me know if you need anything else.
```

One function call later, you have what you actually wanted:

```ts
import { extractJson } from "llm-json-extract";

const data = extractJson(llmOutput);
// { items: ["apple", "banana", "cherry"], count: 3 }
```

Add a schema and it's **fully typed and validated** too:

```ts
import { extractJsonWith } from "llm-json-extract";
import { z } from "zod";

const Schema = z.object({ items: z.array(z.string()), count: z.number() });

const data = extractJsonWith(llmOutput, Schema);
//    ^? { items: string[]; count: number }
```

Or from the shell, with no glue code at all:

```bash
claude -p '...' | npx llm-json-extract
```

No prompt gymnastics. No `"Respond with ONLY JSON, nothing else!!"` begging.
Let the model think out loud — this library finds the answer.

---

## Why does this exist?

The Anthropic API has tool use. OpenAI has Structured Outputs. **But a huge amount of real-world LLM plumbing never touches those APIs:**

- Shelling out to **`claude -p`** or **`codex exec`** from a script — you get free-form text back, period.
- **Local models** via Ollama / llama.cpp, where JSON mode is unreliable or unavailable.
- **Agent pipelines** where the model's response mixes reasoning, tool chatter, and the answer.
- Any place you ask for JSON **via prompt** instead of via API parameter.

And there's a quality angle: forcing a model into JSON-only output often **hurts accuracy on reasoning-heavy tasks**. The pattern that works better — and the one [Anthropic recommends](https://docs.anthropic.com/en/docs/build-with-claude/prompt-engineering/use-xml-tags) — is to let the model reason freely and wrap its final answer in an XML tag like `<result>…</result>`, then extract it.

`llm-json-extract` is that pattern, productionized: tag extraction with **layered fallbacks** for every way models don't quite follow instructions, plus **built-in repair** for the almost-JSON they produce, plus **schema validation** that automatically skips wrong candidates.

## Highlights

- 🧠 **Prose-tolerant** — reasoning, apologies, and closing pleasantries are all ignored; only the answer comes out
- 🏷️ **XML-tag aware** — `<result>`, `<json>`, `<output>` by default; fully configurable
- 🪜 **Layered fallbacks** — tag → ` ```json ` fence → bare fence → balanced `{…}` / `[…]` in raw text
- 🔁 **Parse-aware fallthrough** — if the best candidate fails to parse (or fails your schema), the next one is tried automatically
- 🎯 **Example-echo safe** — `pickLast` grabs the *final* `<result>` block, not the example the model copied from your prompt
- 🩹 **Repairs almost-JSON** — trailing commas, single quotes, comments, unquoted keys, and unclosed containers via built-in repair
- ✂️ **Truncation-aware** — output cut off by a token limit fails loudly with `truncated: true` instead of yielding partial data (opt in to repairing it with `allowTruncated`)
- ✅ **Bring your own validator** — pass zod, valibot, arktype, or any [Standard Schema](https://standardschema.dev/) / `.parse()` / `(unknown) => T` validator directly
- 🖥️ **`npx llm-json-extract` CLI included** — pipe `claude -p` / `codex exec` output straight through, zero glue code
- 🪶 **Tiny & dependable** — zero runtime dependencies, ESM + CJS, full TypeScript types, tree-shakeable
- 🧯 **Typed errors** — `LlmJsonExtractError` tells you *which stage* failed (`extract` / `parse` / `validate`) and hands you the raw text for debugging

## Install

```bash
npm install llm-json-extract
# pnpm add llm-json-extract
# yarn add llm-json-extract
```

Requires Node 18+ (tested on 20 / 22 / 24 / 26; Node 18 is EOL — covered by a smoke test only). Works in ESM and CommonJS.

## 60-second tutorial

**1. Prompt the model** — ask it to wrap the answer, and explicitly *allow* prose:

```text
Think through the problem step by step, then put your final JSON answer
in <result>...</result>. Anything outside the tags is ignored.
```

**2. Extract:**

```ts
import { extractJson } from "llm-json-extract";

const data = extractJson(llmOutput); // unknown — parsed JSON
```

**3. Or extract + validate in one step** (recommended — wrong candidates that happen to parse are skipped until one satisfies your schema):

```ts
import { extractJsonWith } from "llm-json-extract";
import { z } from "zod";

const User = z.object({
  name: z.string(),
  age: z.number(),
  hobbies: z.array(z.string()),
});

const user = extractJsonWith(llmOutput, User);
//    ^? z.infer<typeof User>
```

That's the whole API for most users. Two more functions exist for advanced cases — see [API](#api).

## What it survives

Real model output is messy in predictable ways. All of these extract cleanly with the defaults:

| The model did this | What happens |
| --- | --- |
| Wrapped the answer in `<result>…</result>` with prose around it | Tag body is extracted — the happy path |
| Used `<json>` or `<output>` instead | Also matched by default; tag list is configurable |
| Echoed your prompt's `<result>` example *and* gave a real answer | `pickLast` picks the final block; the echo is still tried as a fallback |
| Ignored the tags and used a ` ```json ` (or `~~~json`, `jsonc`, `json5`) code fence | Fence fallback catches it, including fences with info-string metadata |
| Drafted example JSON inside `<think>` / `<thinking>` / `<reasoning>` before answering | Answers outside reasoning blocks win; thinking blocks stay as fallback |
| Ignored the fence too and dumped bare JSON mid-paragraph | Balanced `{…}` / `[…]` scanner catches it |
| Emitted trailing commas, `//`/`/*`/`#` comments, single/triple quotes, Python `r"..."`/tuples, unquoted keys, regexes | Built-in repair fixes it before `JSON.parse` |
| Put triple backticks *inside* a JSON string value | Fence parsing is CommonMark-aware; the fence doesn't end early |
| Added "Hope this helps!" on its own line *inside* the tag or fence | The leading object/array is used; the prose is not merged into it |
| Cited sources as `[1]` or wrote `[Thinking]` before bare JSON | Bracketed prose is tried only after real-looking data |
| Got cut off by a token limit mid-answer (no closing tag, open brackets) | Throws with `truncated: true` so you can retry with a larger limit — or pass `allowTruncated: true` to repair and use the partial JSON |
| Stopped at a `</result>` stop sequence, so the closing tag is missing | The complete JSON before it is used |
| Produced a first candidate that parses but fails your schema | `extractJsonWith` moves on to the next candidate |
| Returned nothing JSON-shaped at all | Throws `LlmJsonExtractError` with `stage` and the raw text |

## API

| Function | Returns | Use when |
| --- | --- | --- |
| `extractJsonWith(text, schema, opts?)` | `T` (validated) | **Default choice.** You know the shape you expect |
| `extractJson(text, opts?)` | `unknown` (parsed) | You'll validate or inspect it yourself |
| `extractJsonString(text, opts?)` | `string \| null` | You want the raw JSON substring (piping, logging) |
| `extractJsonCandidates(text, opts?)` | `string[]` | You want every candidate to score/pick yourself |

### `extractJsonWith` — extract, parse, validate

Accepts **anything with a `.parse(unknown) => T` method** (zod), **any synchronous [Standard Schema v1](https://standardschema.dev/) schema** (valibot, arktype, zod, etc.), or **any plain function** `(unknown) => T` that throws on bad input:

```ts
// zod — pass the schema directly
const user = extractJsonWith(text, UserSchema);

// valibot (Standard Schema v1) — pass the schema directly
import * as v from "valibot";
const UserSchema = v.object({ name: v.string(), age: v.number() });
const user = extractJsonWith(text, UserSchema);

// arktype (Standard Schema v1) — pass the schema directly
import { type } from "arktype";
const User = type({ name: "string", age: "number" });
const user = extractJsonWith(text, User);

// no library at all
const user = extractJsonWith(text, (x) => {
  if (typeof x !== "object" || x === null || !("name" in x)) throw new Error("nope");
  return x as { name: string };
});
```

Candidates that parse but **fail validation are skipped** in favor of the next one — this is what makes stray object literals in prose harmless.

### `extractJson` — extract and parse

```ts
const data = extractJson(llmOutput); // unknown
```

Tries each candidate in order and returns the first that parses. Structured results (objects/arrays) are preferred over primitives, so repair turning a stray prose word into a JSON string can't mask the real answer.

### `extractJsonString` / `extractJsonCandidates`

```ts
const jsonStr = extractJsonString(llmOutput);      // best candidate, unparsed
const all = extractJsonCandidates(llmOutput);      // every candidate, ordered by preference
```

## CLI

The package ships a command-line tool with the same extraction pipeline, so shell scripts get the same robustness as code — no glue required:

```bash
# pipe from stdin
claude -p 'List 3 fruits. Reply as <result>{"items":[...]}</result>.' | llm-json-extract

# or read a file, pretty-printed
llm-json-extract --pretty response.txt
```

(Use `npx llm-json-extract` if it isn't installed globally or in the current project.)

| Flag | Effect |
| --- | --- |
| `-t, --tag <name>` | Tag to scan for (repeatable; replaces the defaults `result`, `json`, `output`) |
| `--first` | Prefer the first tag match instead of the last |
| `--no-fence` / `--no-bare` / `--no-repair` | Disable individual fallback/repair stages |
| `--allow-truncated` | Repair and print JSON that was cut off mid-answer instead of failing |
| `-r, --raw` | Print the extracted candidate as-is, without parsing or repairing |
| `-p, --pretty` | Pretty-print the parsed JSON (2-space indent) |
| `-h, --help` / `-V, --version` | Help / version |

Exit codes: `0` success, `1` nothing extracted or parsed (or the answer was cut off), `2` usage error — so `||` fallbacks and retry loops in shell scripts just work.

## Recipes

### Wrap `codex exec` (or any CLI) in a typed function

```ts
import { execSync } from "node:child_process";
import { extractJsonWith } from "llm-json-extract";
import { z } from "zod";

const Fruits = z.object({ items: z.array(z.string()) });

function askForFruits(): z.infer<typeof Fruits> {
  const out = execSync(`codex exec "List 3 fruits as <result>{...}</result>"`, {
    encoding: "utf8",
  });
  return extractJsonWith(out, Fruits);
}
```

### Retry loop that feeds the failure back to the model

`LlmJsonExtractError` carries everything you need to tell the model what went wrong:

```ts
import { extractJsonWith, LlmJsonExtractError } from "llm-json-extract";

async function askWithRetry<T>(prompt: string, schema: { parse: (x: unknown) => T }) {
  let lastHint = "";
  let maxTokens = 1024;
  for (let attempt = 0; attempt < 3; attempt++) {
    const output = await callModel(prompt + lastHint, { maxTokens });
    try {
      return extractJsonWith(output, schema);
    } catch (e) {
      if (!(e instanceof LlmJsonExtractError)) throw e;
      if (e.truncated) {
        // The answer was fine but ran out of room: give it more, same prompt.
        maxTokens *= 2;
        continue;
      }
      // e.message includes the parser or validator error (e.g. which field
      // failed your schema), which is the most useful hint for the model.
      lastHint = `\n\nYour previous reply failed at the "${e.stage}" stage: ${e.message}` +
        `${e.extracted ? `\nIt contained: ${e.extracted}` : ""}\n` +
        `Reply again with valid JSON inside <result>...</result>.`;
    }
  }
  throw new Error("Model never produced valid JSON");
}
```

### Prompting tips

The library's superpower is that **you don't have to suppress the model's reasoning** — so don't. Prompts like this get better answers *and* parse reliably:

```text
Think step by step. When you're done, wrap your final JSON answer in
<result>...</result>. Prose outside the tags is fine and will be ignored.
```

If your prompt contains a formatting *example*, use a different tag for it so it can never be confused with the answer:

```text
Example format (do not copy these values):
<example>{"score": 0}</example>

Your real answer goes in <result>...</result>.
```

(Even if the model echoes a `<result>` example, `pickLast` usually saves you — the real answer comes last. The distinct tag just makes it bulletproof.)

## Options

Every function takes the same options object. These are the defaults:

```ts
extractJson(llmOutput, {
  tags: ["result", "json", "output"], // tag names to scan for (case-insensitive, attributes OK)
  pickLast: true,     // prefer the tag match closest to the end of the text
  tryCodeFence: true, // fall back to ```json / ``` fenced blocks
  tryBareJson: true,  // fall back to balanced {...} / [...] runs in raw text
  repair: true,       // repair common LLM JSON mistakes before JSON.parse
  allowTruncated: false, // throw (rather than repair) when the answer was cut off mid-JSON
});
```

> **Truncated output:** when the answer stops mid-JSON (typically a token limit), `extractJson` and `extractJsonWith` throw an `LlmJsonExtractError` with `truncated: true` instead of returning partial data — so a cut-off `"reason": "The essay is"` can't pass your schema, and an example echoed earlier in the output is never returned in its place. Pass `allowTruncated: true` to repair and accept the partial JSON. A missing closing tag alone is fine: with a `</result>` stop sequence, complete JSON before it is used as usual.

> **Note:** tag priority is decided by *document position* (per `pickLast`), not by order in the `tags` array.

## Error handling

All failures throw a single, inspectable error type:

```ts
import { extractJson, LlmJsonExtractError } from "llm-json-extract";

try {
  const data = extractJson(llmOutput);
} catch (e) {
  if (e instanceof LlmJsonExtractError) {
    e.stage;     // "extract" — nothing JSON-shaped found, or the answer was cut off
                 // "parse"   — candidates found, none parsed
                 // "validate"— parsed, but your schema rejected everything
    e.truncated; // true if the answer was cut off mid-JSON (see allowTruncated)
    e.raw;       // the full original input
    e.extracted; // the substring that was attempted (or null)
    e.cause;     // the underlying JSON.parse / validator error
  }
}
```

## How it works

```
input text
   │
   ├─ 1. tag matches        <result>…</result>, <json>…</json>, <output>…</output>
   │       preferred match first (pickLast), then the rest in document order;
   │       a tag left unclosed (stop sequence or cut-off) runs to the end
   ├─ 2. code fences        ```json blocks first, then bare ``` blocks
   └─ 3. bare JSON          balanced {…} / […] runs, string- and escape-aware,
           plus a container still open at the end of the text;
           bracketed prose like [1] or [Thinking] is tried last
   │
   ▼
candidate list ──► for each: built-in repair → JSON.parse → (your validator)
                             first success wins; objects/arrays beat primitives
```

Details worth knowing:

- Tag matching is case-insensitive and tolerates attributes (`<result lang="json">`).
- Candidates strictly inside closed reasoning blocks (`<think>`, `<thinking>`, `<reasoning>`, `<thought>`, `<scratchpad>`) are deprioritized behind answers outside them, while still kept as a fallback if no outside candidate exists (and literal `<think>…</think>` inside a JSON string is untouched).
- If a tag or fence body wraps an object/array in prose (`Here is the JSON:\n{…}` or `{…}\nHope this helps!`), the embedded container is also offered as a candidate on its own. Newline-delimited JSON is only joined into an array when every line is an object or array, so a trailing prose line is never wrapped into the result.
- `//` and `/* */` glued to a word or colon (`http://…`, `src/*`) are treated as text rather than comments.
- The bare-JSON scanner respects strings delimited by double, single, or smart quotes, escapes, and `//` / `/* */` comments, so braces and comment markers inside quoted values stay inside the candidate.
- When an unmatched quote requires recovery, containers that parse without completing unmatched quotes or brackets are preserved as whole candidates. Recovery may select an enclosing parent, but cannot replace a complete container with an internal fragment. Raw candidates remain unchanged, including with `repair: false`.
- Fence parsing uses a linear-time CommonMark-aware scanner — a ```` ``` ```` inside a JSON string won't terminate the block, non-JSON fences (like ` ```python `) are skipped without mis-pairing, `jsonc` / `json5` / `jsonl` / `ndjson`, tilde (`~~~`), and 4+ delimiter fences are recognized, and cut-off fences at EOF are detected.
- Extraction uses linear-time bounded scans; bare-candidate recovery also checks disjoint containers and sorts candidate spans.
- The independent built-in repairer covers the documented regular-parser categories from `jsonrepair` 3.15, including HTML-encoded quotes. Severely ambiguous malformed inputs can still be interpreted differently.
- There is no streaming repair API: this project extracts candidates from complete text, so streamed input must be buffered first.

## When *not* to use this

If you're calling the Anthropic or OpenAI API directly, use **tool use** (Claude) or **Structured Outputs** (OpenAI). They enforce the schema at the decoding step — a stronger guarantee than any post-hoc parser can give. This library is for all the places where that option doesn't exist.

| | Provider structured output | `JSON.parse` | `jsonrepair` alone | **llm-json-extract** |
| --- | :-: | :-: | :-: | :-: |
| Works with CLI / local / prompt-only output | ❌ | ✅ | ✅ | ✅ |
| Finds JSON buried in prose & reasoning | — | ❌ | ❌ | ✅ |
| Repairs trailing commas, comments, quotes | — | ❌ | ✅ | ✅ |
| Multiple candidates with fallback | — | ❌ | ❌ | ✅ |
| Schema validation with candidate retry | ✅ (enforced) | ❌ | ❌ | ✅ |

## FAQ

**Does it need zod?**
No. There are zero runtime dependencies. Validation is opt-in and works with zod, valibot, arktype, or any function that throws on bad input.

**What if the model outputs *only* JSON, no tags or prose?**
Works fine — the bare-JSON fallback picks it up. Tags just make extraction unambiguous.

**Can I use my own tag names?**
Yes: `extractJson(text, { tags: ["answer"] })`.

**Does it handle streaming?**
Buffer the stream first — extraction operates on complete text. (The CLI already does this when you pipe into it.)

**How big is it?**
A few kilobytes with no runtime dependencies. Check the bundle badge at the top for the current min+gzip number.

## Contributing

Bug reports and PRs are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md). The test suite (`npm test`) covers every fallback path, and CI runs on Node 20–26.

## License

[MIT](./LICENSE) © Keisuke Karijuku
