#!/usr/bin/env tsx

/**
 * The suite runs with HOME and every agent home variable in a temp directory
 * (tests/home-sandbox.mjs), so a global install in a test cannot reach the
 * developer's real configs.
 *
 * Run with: npx tsx --import ./tests/home-sandbox.mjs tests/home-sandbox.test.ts
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";

import { agents } from "../src/agents.js";
import { getConfigPath } from "../src/installer.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`✗ ${name}`);
    console.log(`  ${error instanceof Error ? error.message : String(error)}`);
    failed++;
  }
}

const realHome = userInfo().homedir;
const sandbox = process.env.ADD_MCP_TEST_HOME ?? "";

test("homedir() is the sandbox, not the real home", () => {
  assert.ok(sandbox.length > 0, "ADD_MCP_TEST_HOME is not set");
  assert.strictEqual(homedir(), sandbox);
  assert.notStrictEqual(homedir(), realHome);
});

test("every global config path resolves inside the sandbox", () => {
  for (const [name, agent] of Object.entries(agents)) {
    const path = getConfigPath(agent, { local: false });
    assert.ok(path.startsWith(sandbox), `${name} resolves to ${path}`);
  }
});

test("a write into the real home is refused", () => {
  // The directory does not exist, so a write that got past the fence would
  // fail with ENOENT instead of creating anything.
  const target = join(realHome, ".add-mcp-home-sandbox-probe", "probe");
  assert.throws(() => writeFileSync(target, "x"), /home-sandbox: refused/);
  const refused: unknown = Reflect.get(
    globalThis,
    Symbol.for("add-mcp.home-sandbox.refused"),
  );
  assert.ok(
    Array.isArray(refused) && refused.length === 1,
    "refusal not recorded",
  );
  refused.length = 0;
});

test("a spawned process inherits the sandbox", () => {
  const result = spawnSync(
    process.execPath,
    ["-e", "console.log(require('node:os').homedir())"],
    { encoding: "utf-8" },
  );
  assert.strictEqual(result.status, 0, result.stderr);
  assert.strictEqual(result.stdout.trim(), sandbox);
});

test("every test script entry loads the sandbox", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
  ) as { scripts: Record<string, string> };
  for (const name of ["test", "test:unit", "test:e2e"]) {
    for (const command of scripts[name]?.split("&&") ?? []) {
      assert.match(
        command.trim(),
        /^tsx --import \.\/tests\/home-sandbox\.mjs tests\//,
        `${name}: ${command.trim()}`,
      );
    }
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
