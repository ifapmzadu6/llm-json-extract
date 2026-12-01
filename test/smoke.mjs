import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sample = "<result>{items: ['apple', 'banana',], count: 2}</result>";
const expected = { items: ["apple", "banana"], count: 2 };
const expectedExtracted = "{items: ['apple', 'banana',], count: 2}";

const isWindows = process.platform === "win32";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tempDir = mkdtempSync(join(tmpdir(), "llm-json-extract-smoke-"));

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    ...options,
  });

  if (result.status !== 0) {
    if (result.error !== undefined) throw result.error;
    throw new Error(`${command} ${args.join(" ")} failed with status ${result.status}`);
  }
}

try {
  const npmOptions = { shell: isWindows };

  run(npm, ["pack", "--silent", "--pack-destination", tempDir], npmOptions);

  const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const tarball = join(tempDir, `${name}-${version}.tgz`);
  const consumerDir = join(tempDir, "consumer");

  run(npm, ["init", "--yes"], { cwd: tempDir, ...npmOptions });
  run(npm, ["install", "--ignore-scripts", "--omit=dev", tarball], {
    cwd: tempDir,
    ...npmOptions,
  });

  const installedPackage = JSON.parse(
    readFileSync(join(tempDir, "node_modules", name, "package.json"), "utf8"),
  );
  if (Object.keys(installedPackage.dependencies ?? {}).length !== 0) {
    throw new Error("published package must not have runtime dependencies");
  }

  // Library bundles must remain Browser/Edge-safe with zero Node-only imports.
  for (const entry of ["dist/index.js", "dist/index.cjs"]) {
    const bundle = readFileSync(join(tempDir, "node_modules", name, entry), "utf8");
    assert.doesNotMatch(
      bundle,
      /["']node:|process\.|Buffer\./,
      `${entry} must not reference Node-only APIs`,
    );
  }

  const esmTest = `
    import assert from "node:assert/strict";
    import { extractJson, extractJsonString, extractJsonWith } from "${name}";
    const sample = ${JSON.stringify(sample)};
    const expected = ${JSON.stringify(expected)};
    assert.deepEqual(extractJson(sample), expected);
    assert.equal(extractJsonString(sample), ${JSON.stringify(expectedExtracted)});
    const standardSchema = {
      "~standard": {
        version: 1,
        vendor: "smoke",
        validate: (v) =>
          typeof v === "object" && v !== null && "count" in v
            ? { value: v }
            : { issues: [{ message: "missing count" }] },
      },
    };
    assert.deepEqual(extractJsonWith(sample, standardSchema), expected);
  `;

  const cjsTest = `
    const assert = require("node:assert/strict");
    const { extractJson, extractJsonString, extractJsonWith } = require("${name}");
    const sample = ${JSON.stringify(sample)};
    const expected = ${JSON.stringify(expected)};
    assert.deepEqual(extractJson(sample), expected);
    assert.equal(extractJsonString(sample), ${JSON.stringify(expectedExtracted)});
    const standardSchema = {
      "~standard": {
        version: 1,
        vendor: "smoke",
        validate: (v) =>
          typeof v === "object" && v !== null && "count" in v
            ? { value: v }
            : { issues: [{ message: "missing count" }] },
      },
    };
    assert.deepEqual(extractJsonWith(sample, standardSchema), expected);
  `;

  run(process.execPath, ["-e", "require('node:fs').mkdirSync(process.argv[1])", consumerDir]);
  writeFileSync(join(consumerDir, "esm.mjs"), esmTest);
  writeFileSync(join(consumerDir, "cjs.cjs"), cjsTest);

  run(process.execPath, [join(consumerDir, "esm.mjs")], { cwd: tempDir });
  run(process.execPath, [join(consumerDir, "cjs.cjs")], { cwd: tempDir });

  // CLI: run the installed bin script end-to-end, piping messy output through stdin.
  const cliScript = join(tempDir, "node_modules", name, "dist", "cli.js");
  const messy = `prose before <result>{"items": ['apple', 'banana'], "count": 2,}</result> after`;
  const cliResult = spawnSync(process.execPath, [cliScript], {
    cwd: tempDir,
    input: messy,
    encoding: "utf8",
  });
  if (cliResult.error !== undefined) throw cliResult.error;
  assert.equal(cliResult.status, 0, `CLI exited ${cliResult.status}: ${cliResult.stderr}`);
  assert.deepEqual(JSON.parse(cliResult.stdout), expected);

  const cliFailure = spawnSync(process.execPath, [cliScript], {
    cwd: tempDir,
    input: "no json here",
    encoding: "utf8",
  });
  if (cliFailure.error !== undefined) throw cliFailure.error;
  assert.equal(cliFailure.status, 1, `CLI exited ${cliFailure.status}, expected 1`);
  assert.match(cliFailure.stderr, /stage: extract/);

  // A reader that stops early (`| head`) must not produce an EPIPE stack trace.
  const bigInput = join(tempDir, "big.txt");
  const numbers = Array.from({ length: 200_000 }, (_, index) => index);
  writeFileSync(bigInput, `<result>${JSON.stringify(numbers)}</result>`);
  const earlyClose = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliScript, "--pretty", bigInput], { cwd: tempDir });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.once("data", () => child.stdout.destroy());
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stderr }));
  });
  assert.equal(earlyClose.stderr, "", `CLI wrote to stderr: ${earlyClose.stderr}`);
  assert.equal(earlyClose.status, 0, `CLI exited ${earlyClose.status} after early close`);
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}
