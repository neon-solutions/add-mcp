#!/usr/bin/env tsx

/**
 * Tests for how a typed target becomes a server config:
 * parseSource() followed by buildServerConfig().
 *
 * Run with: npx tsx tests/source-to-config.test.ts
 */

import assert from "node:assert";
import { parseSource, looksLikePath } from "../src/source-parser.js";
import {
  buildServerConfig,
  type BuildServerConfigOptions,
} from "../src/installer.js";
import type { McpServerConfig, SourceType } from "../src/types.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`✗ ${name}`);
    console.error(`  ${(err as Error).message}`);
    failed++;
  }
}

interface Example {
  input: string;
  type: SourceType;
  value: string;
  /** Omitted where the current name is not a settled expectation. */
  inferredName?: string;
  options?: BuildServerConfigOptions;
  config: McpServerConfig;
}

const examples: Example[] = [
  {
    input: "https://api.example.io/mcp",
    type: "remote",
    value: "https://api.example.io/mcp",
    inferredName: "example",
    config: { type: "http", url: "https://api.example.io/mcp" },
  },
  {
    input: "https://mcp.neon.tech/mcp",
    type: "remote",
    value: "https://mcp.neon.tech/mcp",
    inferredName: "neon",
    options: { headers: { Authorization: "Bearer token" } },
    config: {
      type: "http",
      url: "https://mcp.neon.tech/mcp",
      headers: { Authorization: "Bearer token" },
    },
  },
  {
    input: "@modelcontextprotocol/server-postgres@0.6.2",
    type: "package",
    value: "@modelcontextprotocol/server-postgres@0.6.2",
    inferredName: "postgres",
    options: { env: { DATABASE_URL: "postgres://localhost/app" } },
    config: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres@0.6.2"],
      env: { DATABASE_URL: "postgres://localhost/app" },
    },
  },
  {
    input: "npx -y @org/mcp-server --flag value",
    type: "command",
    value: "npx -y @org/mcp-server --flag value",
    inferredName: "mcp-server",
    config: {
      command: "npx",
      args: ["-y", "@org/mcp-server", "--flag", "value"],
    },
  },
  {
    // inferredName is "/path/to/server.js"; not asserted until a basename rule is decided.
    input: "node /path/to/server.js --port 3000",
    type: "command",
    value: "node /path/to/server.js --port 3000",
    options: { env: { NODE_ENV: "production" } },
    config: {
      command: "node",
      args: ["/path/to/server.js", "--port", "3000"],
      env: { NODE_ENV: "production" },
    },
  },
  {
    input: "executor mcp",
    type: "command",
    value: "executor mcp",
    inferredName: "executor",
    config: { command: "executor", args: ["mcp"] },
  },
  {
    input: "D:/Tools/My Server/run.cmd",
    type: "command",
    value: "D:/Tools/My Server/run.cmd",
    inferredName: "run",
    config: { command: "D:/Tools/My Server/run.cmd", args: [] },
  },
  {
    input: "~",
    type: "command",
    value: "~",
    config: { command: "~", args: [] },
  },
  {
    input: "npx  -y  mcp-server-github",
    type: "command",
    value: "npx  -y  mcp-server-github",
    inferredName: "github",
    config: { command: "npx", args: ["-y", "mcp-server-github"] },
  },
  {
    input: "npx\t-y\tmcp-server-github",
    type: "command",
    value: "npx\t-y\tmcp-server-github",
    inferredName: "github",
    config: { command: "npx", args: ["-y", "mcp-server-github"] },
  },
  {
    input: "  npx -y \t mcp-server-github --read-only  ",
    type: "command",
    value: "npx -y \t mcp-server-github --read-only",
    inferredName: "github",
    options: { args: ["--workspace", "team-a"] },
    config: {
      command: "npx",
      args: ["-y", "mcp-server-github", "--read-only", "--workspace", "team-a"],
    },
  },
];

for (const example of examples) {
  test(`source to config - ${JSON.stringify(example.input)}`, () => {
    const parsed = parseSource(example.input);
    assert.strictEqual(parsed.type, example.type);
    assert.strictEqual(parsed.value, example.value);
    if (example.inferredName !== undefined) {
      assert.strictEqual(parsed.inferredName, example.inferredName);
    }
    assert.deepStrictEqual(
      buildServerConfig(parsed, example.options),
      example.config,
    );
  });
}

// Deterministic PRNG (mulberry32) so a failure reproduces on every run.
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const commandTokens = ["npx", "node", "python", "uvx", "docker", "executor"];
const argTokens = [
  "-y",
  "--flag",
  "value",
  "--port=3000",
  "@org/mcp-server@1.2.3",
  "mcp-server-github",
  "/path/to/server.js",
  "C:\\tools\\server.exe",
  "https://example.com/mcp",
  "KEY=a=b",
  "-",
];
const whitespace = [" ", "\t"];

function generateCommandInput(random: () => number): string {
  const pick = <T>(items: T[]): T =>
    items[Math.floor(random() * items.length)]!;
  const separator = () => {
    let run = pick(whitespace);
    while (random() < 0.3) run += pick(whitespace);
    return run;
  };
  const tokens = [pick(commandTokens)];
  const argCount = 1 + Math.floor(random() * 5);
  for (let i = 0; i < argCount; i++) tokens.push(pick(argTokens));

  let input = tokens[0]!;
  for (const token of tokens.slice(1)) input += separator() + token;
  if (random() < 0.2) input = separator() + input;
  if (random() < 0.2) input += separator();
  return input;
}

test("property - command splitting round-trips with whitespace collapsed", () => {
  const seed = 20261202;
  const random = createRandom(seed);
  for (let i = 0; i < 500; i++) {
    const input = generateCommandInput(random);
    assert.ok(!looksLikePath(input.trim()), `generator produced a path`);

    const parsed = parseSource(input);
    const context = `seed ${seed}, case ${i}, input ${JSON.stringify(input)}`;
    assert.strictEqual(parsed.type, "command", context);

    const { command, args } = buildServerConfig(parsed);
    assert.ok(command !== undefined && args !== undefined, context);
    assert.ok(
      args.every((arg) => arg.length > 0),
      `${context}: empty arg in ${JSON.stringify(args)}`,
    );
    assert.strictEqual(
      [command, ...args].join(" "),
      input.trim().replace(/\s+/g, " "),
      context,
    );
  }
});

// Summary
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
