#!/usr/bin/env tsx

/**
 * Unit tests for installer.ts
 *
 * Run with: npx tsx --import ./tests/home-sandbox.mjs tests/installer.test.ts
 */

import assert from "node:assert";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  chmodSync,
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildServerConfig,
  getConfigPath,
  installServer,
  installServerForAgent,
  updateGitignoreWithPaths,
} from "../src/installer.js";
import { agents } from "../src/agents.js";
import { removeServer } from "../src/lib.js";
import { parseSource } from "../src/source-parser.js";
import { applyFieldSupport } from "../src/schema.js";
import * as jsonc from "jsonc-parser";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import yaml from "js-yaml";
import type { AgentType } from "../src/types.js";

// smol-toml tables have no prototype, and deepStrictEqual compares prototypes.
const TOML = {
  parse: (text: string) => structuredClone(parseToml(text)),
  stringify: stringifyToml,
};

let passed = 0;
let failed = 0;
let tempDirs: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`\u2713 ${name}`);
    passed++;
  } catch (err) {
    console.log(`\u2717 ${name}`);
    console.error(`  ${(err as Error).message}`);
    failed++;
  }
}

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "add-mcp-installer-test-"));
  tempDirs.push(dir);
  return dir;
}

function cleanup() {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
  tempDirs = [];
}

function readJsonConfig(filePath: string): Record<string, unknown> {
  const content = readFileSync(filePath, "utf-8");
  return JSON.parse(content);
}

function readTomlConfig(filePath: string): Record<string, unknown> {
  return TOML.parse(readFileSync(filePath, "utf-8"));
}

// buildServerConfig tests - Remote
test("buildServerConfig - remote URL defaults to http", () => {
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.type, "http");
  assert.strictEqual(config.url, "https://mcp.example.com/api");
  assert.strictEqual(config.command, undefined);
});

test("buildServerConfig - remote URL with headers", () => {
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed, {
    headers: {
      Authorization: "Bearer token",
      "X-Custom": "value",
    },
  });

  assert.deepStrictEqual(config.headers, {
    Authorization: "Bearer token",
    "X-Custom": "value",
  });
});

test("buildServerConfig - remote URL with path", () => {
  const parsed = parseSource("https://api.company.com/mcp/v1");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.type, "http");
  assert.strictEqual(config.url, "https://api.company.com/mcp/v1");
});

test("buildServerConfig - remote URL with transport sse", () => {
  const parsed = parseSource("https://mcp.example.com/sse");
  const config = buildServerConfig(parsed, { transport: "sse" });

  assert.strictEqual(config.type, "sse");
  assert.strictEqual(config.url, "https://mcp.example.com/sse");
});

test("buildServerConfig - remote URL with transport http", () => {
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed, { transport: "http" });

  assert.strictEqual(config.type, "http");
  assert.strictEqual(config.url, "https://mcp.example.com/mcp");
});

// buildServerConfig tests - Package
test("buildServerConfig - simple package", () => {
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, ["-y", "mcp-server-postgres"]);
  assert.strictEqual(config.url, undefined);
});

test("buildServerConfig - scoped package", () => {
  const parsed = parseSource("@modelcontextprotocol/server-postgres");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, [
    "-y",
    "@modelcontextprotocol/server-postgres",
  ]);
});

test("buildServerConfig - package with version", () => {
  const parsed = parseSource("mcp-server@1.0.0");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, ["-y", "mcp-server@1.0.0"]);
});

test("buildServerConfig - package includes env when provided", () => {
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed, {
    env: {
      API_KEY: "secret",
      DATABASE_URL: "postgres://localhost/my-db",
    },
  });

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, ["-y", "mcp-server-postgres"]);
  assert.deepStrictEqual(config.env, {
    API_KEY: "secret",
    DATABASE_URL: "postgres://localhost/my-db",
  });
});

test("buildServerConfig - package appends args when provided", () => {
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed, {
    args: ["--read-only", "--workspace", "team-a"],
  });

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, [
    "-y",
    "mcp-server-postgres",
    "--read-only",
    "--workspace",
    "team-a",
  ]);
});

test("buildServerConfig - package includes env and args together", () => {
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed, {
    env: {
      DATABASE_URL: "postgres://localhost/my-db",
    },
    args: ["--read-only"],
  });

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, [
    "-y",
    "mcp-server-postgres",
    "--read-only",
  ]);
  assert.deepStrictEqual(config.env, {
    DATABASE_URL: "postgres://localhost/my-db",
  });
});

// buildServerConfig tests - Command
test("buildServerConfig - npx command", () => {
  const parsed = parseSource("npx -y @org/mcp-server");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, ["-y", "@org/mcp-server"]);
});

test("buildServerConfig - node command", () => {
  const parsed = parseSource("node /path/to/server.js --port 3000");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, ["/path/to/server.js", "--port", "3000"]);
});

test("buildServerConfig - python command", () => {
  const parsed = parseSource("python -m mcp_server");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "python");
  assert.deepStrictEqual(config.args, ["-m", "mcp_server"]);
});

test("buildServerConfig - command with multiple args", () => {
  const parsed = parseSource(
    "npx -y mcp-server --db postgres://localhost --verbose",
  );
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, [
    "-y",
    "mcp-server",
    "--db",
    "postgres://localhost",
    "--verbose",
  ]);
});

test("buildServerConfig - command includes env when provided", () => {
  const parsed = parseSource("node /path/to/server.js --port 3000");
  const config = buildServerConfig(parsed, {
    env: {
      NODE_ENV: "production",
      FOO: "bar=baz",
    },
  });

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, ["/path/to/server.js", "--port", "3000"]);
  assert.deepStrictEqual(config.env, {
    NODE_ENV: "production",
    FOO: "bar=baz",
  });
});

test("buildServerConfig - command appends args when provided", () => {
  const parsed = parseSource("node /path/to/server.js --port 3000");
  const config = buildServerConfig(parsed, {
    args: ["--read-only"],
  });

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, [
    "/path/to/server.js",
    "--port",
    "3000",
    "--read-only",
  ]);
});

// Regression: https://github.com/neon-solutions/add-mcp/issues/29
// Absolute paths must be preserved verbatim as the command — never split on
// spaces, even when the path itself contains spaces.
test("buildServerConfig - absolute path with spaces stays a single command", () => {
  const parsed = parseSource(
    "/Applications/Hopper Disassembler.app/Contents/MacOS/HopperMCPServer",
  );
  const config = buildServerConfig(parsed);

  assert.strictEqual(
    config.command,
    "/Applications/Hopper Disassembler.app/Contents/MacOS/HopperMCPServer",
  );
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - absolute path with spaces still accepts --args", () => {
  const parsed = parseSource(
    "/Applications/Hopper Disassembler.app/Contents/MacOS/HopperMCPServer",
  );
  const config = buildServerConfig(parsed, {
    args: ["--port", "3000"],
    env: { LOG_LEVEL: "debug" },
  });

  assert.strictEqual(
    config.command,
    "/Applications/Hopper Disassembler.app/Contents/MacOS/HopperMCPServer",
  );
  assert.deepStrictEqual(config.args, ["--port", "3000"]);
  assert.deepStrictEqual(config.env, { LOG_LEVEL: "debug" });
});

test("buildServerConfig - absolute path without spaces", () => {
  const parsed = parseSource("/usr/local/bin/my-mcp-server");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "/usr/local/bin/my-mcp-server");
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - home-relative path with spaces", () => {
  const parsed = parseSource("~/My Tools/server-bin");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "~/My Tools/server-bin");
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - dot-relative path with spaces", () => {
  const parsed = parseSource("./local bin/my-server");
  const config = buildServerConfig(parsed);

  assert.strictEqual(config.command, "./local bin/my-server");
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - Windows path with spaces", () => {
  const parsed = parseSource("C:\\Program Files\\My App\\bin\\server.exe");
  const config = buildServerConfig(parsed);

  assert.strictEqual(
    config.command,
    "C:\\Program Files\\My App\\bin\\server.exe",
  );
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - path target splits off trailing flags", () => {
  const config = buildServerConfig(parseSource("/usr/local/bin/my-mcp --flag"));

  assert.strictEqual(config.command, "/usr/local/bin/my-mcp");
  assert.deepStrictEqual(config.args, ["--flag"]);
});

test("buildServerConfig - path with spaces keeps the path before its flags", () => {
  const config = buildServerConfig(
    parseSource('/Applications/My App/bin/server --port 3000 --name "a b"'),
  );

  assert.strictEqual(config.command, "/Applications/My App/bin/server");
  assert.deepStrictEqual(config.args, ["--port", "3000", "--name", "a b"]);
});

test("buildServerConfig - path with a dash between words stays one command", () => {
  const config = buildServerConfig(
    parseSource("/Applications/My App - Beta/bin/server"),
  );

  assert.strictEqual(config.command, "/Applications/My App - Beta/bin/server");
  assert.deepStrictEqual(config.args, []);
});

test("buildServerConfig - dash words with a path separator stay in the path", () => {
  for (const path of [
    "/Applications/App -Beta/bin/server",
    "/opt/My App -2/server",
  ]) {
    const config = buildServerConfig(parseSource(path));
    assert.strictEqual(config.command, path);
    assert.deepStrictEqual(config.args, []);
  }
});

test("buildServerConfig - path flag with a path value splits", () => {
  const config = buildServerConfig(
    parseSource("/opt/My App/server --config=/etc/my app.json -v"),
  );

  assert.strictEqual(config.command, "/opt/My App/server");
  assert.deepStrictEqual(config.args, ["--config=/etc/my", "app.json", "-v"]);
});

test("buildServerConfig - Windows path splits off trailing flags", () => {
  const config = buildServerConfig(
    parseSource("C:\\Program Files\\My App\\server.exe --stdio"),
  );

  assert.strictEqual(config.command, "C:\\Program Files\\My App\\server.exe");
  assert.deepStrictEqual(config.args, ["--stdio"]);
});

test("buildServerConfig - quoted path executable with args", () => {
  const config = buildServerConfig(
    parseSource('"/Applications/My App/bin/server" config.json'),
  );

  assert.strictEqual(config.command, "/Applications/My App/bin/server");
  assert.deepStrictEqual(config.args, ["config.json"]);
});

test("buildServerConfig - double-quoted argument stays one argument", () => {
  const config = buildServerConfig(
    parseSource('npx -y @neon/mcp --token "a b"'),
  );

  assert.strictEqual(config.command, "npx");
  assert.deepStrictEqual(config.args, ["-y", "@neon/mcp", "--token", "a b"]);
});

test("buildServerConfig - single quotes and escapes", () => {
  const config = buildServerConfig(
    parseSource(`node server.js --name 'a "b" c' --msg "say \\"hi\\"" ''`),
  );

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, [
    "server.js",
    "--name",
    'a "b" c',
    "--msg",
    'say "hi"',
    "",
  ]);
});

test("buildServerConfig - quotes inside a word stay literal", () => {
  const config = buildServerConfig(
    parseSource(`node server.js --config {"a":1} --msg don't --opt="x"`),
  );

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, [
    "server.js",
    "--config",
    '{"a":1}',
    "--msg",
    "don't",
    '--opt="x"',
  ]);
});

test("buildServerConfig - path target with a quoted argument", () => {
  for (const [target, command, args] of [
    [
      '/usr/local/bin/server "hello world"',
      "/usr/local/bin/server",
      ["hello world"],
    ],
    [
      '/usr/local/bin/server "hello --world"',
      "/usr/local/bin/server",
      ["hello --world"],
    ],
    [
      "/opt/My App/server 'a b' --flag",
      "/opt/My App/server",
      ["a b", "--flag"],
    ],
  ] as const) {
    const config = buildServerConfig(parseSource(target));
    assert.strictEqual(config.command, command);
    assert.deepStrictEqual(config.args, args);
  }
});

test("buildServerConfig - backslashes outside quotes stay literal", () => {
  const config = buildServerConfig(parseSource("node C:\\mcp\\server.js"));

  assert.strictEqual(config.command, "node");
  assert.deepStrictEqual(config.args, ["C:\\mcp\\server.js"]);
});

test("parseSource - unterminated quote fails with the command", () => {
  assert.throws(
    () => parseSource("npx -y pkg --name 'O Brien"),
    /Unterminated ' quote in command: npx -y pkg --name 'O Brien\./,
  );
  assert.throws(
    () => parseSource('/opt/My App/server --dir "/data'),
    /Unterminated " quote in command: \/opt\/My App\/server --dir "\/data\./,
  );
});

test("buildServerConfig - remote source ignores env", () => {
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed, {
    env: {
      API_KEY: "secret",
    },
    args: ["--ignored"],
  });

  assert.strictEqual(config.type, "http");
  assert.strictEqual(config.url, "https://mcp.example.com/api");
  assert.strictEqual(config.env, undefined);
  assert.strictEqual(config.args, undefined);
});

test("buildServerConfig - remote stores timeout and oauthScopes", () => {
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed, {
    timeout: 30000,
    oauthScopes: ["read", "write"],
  });

  assert.strictEqual(config.timeout, 30000);
  assert.deepStrictEqual(config.oauthScopes, ["read", "write"]);
});

test("buildServerConfig - package ignores timeout and oauthScopes", () => {
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed, {
    timeout: 30000,
    oauthScopes: ["read"],
  });

  assert.strictEqual(config.timeout, undefined);
  assert.strictEqual(config.oauthScopes, undefined);
});

// ============================================
// Capability gating (applyFieldSupport)
// ============================================

test("applyFieldSupport - drops unsupported optional fields without mutating input", () => {
  const original = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    timeout: 30000,
    oauthScopes: ["read", "write"],
  };

  const { config, dropped } = applyFieldSupport(original, ["scopes"]);

  // timeout dropped (unsupported), scopes kept (supported)
  assert.strictEqual(config.timeout, undefined);
  assert.deepStrictEqual(config.oauthScopes, ["read", "write"]);
  assert.deepStrictEqual(dropped, ["timeout"]);

  // Input object is never mutated (it is reused across agents)
  assert.strictEqual(original.timeout, 30000);
  assert.deepStrictEqual(original.oauthScopes, ["read", "write"]);
});

test("applyFieldSupport - keeps all fields when fully supported", () => {
  const { config, dropped } = applyFieldSupport(
    {
      type: "http",
      url: "https://mcp.example.com/mcp",
      timeout: 5000,
      oauthScopes: ["read"],
    },
    ["timeout", "scopes"],
  );

  assert.strictEqual(config.timeout, 5000);
  assert.deepStrictEqual(config.oauthScopes, ["read"]);
  assert.deepStrictEqual(dropped, []);
});

// ============================================
// Per-agent optional field mapping (no leaks)
// ============================================

function installRemoteWith(
  agentType: AgentType,
  tempDir: string,
  extra: { timeout?: number; oauthScopes?: string[] },
) {
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed, extra);
  return installServerForAgent("example", config, agentType, {
    local: true,
    cwd: tempDir,
  });
}

test("installServerForAgent - Cursor maps scopes to auth.scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("cursor", tempDir, {
    oauthScopes: ["read", "write"],
    timeout: 30000,
  });
  assert.ok(result.success);
  // Cursor supports scopes but not timeout
  assert.deepStrictEqual(result.droppedFields, ["timeout"]);

  const saved = readJsonConfig(join(tempDir, ".cursor", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.deepStrictEqual(server.auth, { scopes: ["read", "write"] });
  assert.ok(!("timeout" in server), "timeout must not leak into Cursor config");
  assert.ok(
    !("oauthScopes" in server),
    "raw oauthScopes must never be written",
  );
});

test("installServerForAgent - Gemini maps scopes to oauth.scopes and keeps timeout", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("gemini-cli", tempDir, {
    oauthScopes: ["https://example.com/scope"],
    timeout: 30000,
  });
  assert.ok(result.success);
  assert.strictEqual(result.droppedFields, undefined);

  const saved = readJsonConfig(join(tempDir, ".gemini", "settings.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.deepStrictEqual(server.oauth, {
    scopes: ["https://example.com/scope"],
  });
  assert.strictEqual(server.timeout, 30000);
  assert.ok(
    !("oauthScopes" in server),
    "raw oauthScopes must never be written",
  );
});

test("installServerForAgent - Claude Code keeps timeout, drops scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("claude-code", tempDir, {
    oauthScopes: ["read"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["scopes"]);

  const saved = readJsonConfig(join(tempDir, ".mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.timeout, 12000);
  assert.ok(!("auth" in server));
  assert.ok(!("oauth" in server));
  assert.ok(!("oauthScopes" in server));
});

test("installServerForAgent - Pi maps timeout to requestTimeoutMs", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("pi", tempDir, {
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.strictEqual(result.droppedFields, undefined);

  const saved = readJsonConfig(join(tempDir, ".pi", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.strictEqual(server.requestTimeoutMs, 12000);
  assert.ok(!("type" in server));
  assert.ok(!("timeout" in server));
});

test("installServerForAgent - Pi maps stdio config and timeout", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "postgres",
    {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
      timeout: 12000,
    },
    "pi",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);
  assert.strictEqual(result.droppedFields, undefined);

  const saved = readJsonConfig(join(tempDir, ".pi", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .postgres;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
  assert.deepStrictEqual(server.env, {
    DATABASE_URL: "postgres://localhost/test",
  });
  assert.strictEqual(server.requestTimeoutMs, 12000);
  assert.ok(!("type" in server));
  assert.ok(!("transport" in server));
  assert.ok(!("timeout" in server));
});

test("installServerForAgent - Mastra Code maps scopes to oauth.scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("mastracode", tempDir, {
    oauthScopes: ["read", "write"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["timeout"]);

  const saved = readJsonConfig(join(tempDir, ".mastracode", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.oauth, { scopes: ["read", "write"] });
  assert.ok(!("type" in server));
  assert.ok(!("timeout" in server));
  assert.ok(!("oauthScopes" in server));
});

test("installServerForAgent - Mastra Code stdio omits type", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "postgres",
    {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
    "mastracode",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);

  const saved = readJsonConfig(join(tempDir, ".mastracode", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .postgres;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
  assert.deepStrictEqual(server.env, {
    DATABASE_URL: "postgres://localhost/test",
  });
  assert.ok(!("type" in server));
  assert.ok(!("url" in server));
});

test("getConfigPath - Devin reads XDG_CONFIG_HOME on each call", () => {
  const saved = process.env.XDG_CONFIG_HOME;
  const xdgDir = createTempDir();
  try {
    process.env.XDG_CONFIG_HOME = xdgDir;
    assert.strictEqual(
      getConfigPath(agents.devin),
      join(xdgDir, "devin", "mcp_config.json"),
    );
  } finally {
    if (saved === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = saved;
    }
  }
});

test("getConfigPath - Amp reads XDG_CONFIG_HOME on each call", () => {
  const saved = process.env.XDG_CONFIG_HOME;
  const xdgDir = createTempDir();
  try {
    process.env.XDG_CONFIG_HOME = xdgDir;
    assert.strictEqual(
      getConfigPath(agents.amp),
      join(xdgDir, "amp", "settings.json"),
    );
  } finally {
    if (saved === undefined) {
      delete process.env.XDG_CONFIG_HOME;
    } else {
      process.env.XDG_CONFIG_HOME = saved;
    }
  }
});

test("installServerForAgent - Devin maps scopes to oauthScopes and drops timeout", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("devin", tempDir, {
    oauthScopes: ["read", "write"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["timeout"]);

  const saved = readJsonConfig(join(tempDir, ".devin", "mcp_config.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.deepStrictEqual(server, {
    url: "https://mcp.example.com/mcp",
    transport: "http",
    oauthScopes: ["read", "write"],
  });
});

test("installServerForAgent - Devin stdio writes transport stdio", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "postgres",
    {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
    "devin",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);

  const saved = readJsonConfig(join(tempDir, ".devin", "mcp_config.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .postgres;
  assert.deepStrictEqual(server, {
    command: "npx",
    args: ["-y", "mcp-server-postgres"],
    env: { DATABASE_URL: "postgres://localhost/test" },
    transport: "stdio",
  });
});

test("installServerForAgent - Amp writes the amp.mcpServers key and drops timeout and scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("amp", tempDir, {
    oauthScopes: ["read"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["timeout", "scopes"]);

  const saved = readJsonConfig(join(tempDir, ".amp", "settings.json"));
  assert.deepStrictEqual(saved, {
    "amp.mcpServers": { example: { url: "https://mcp.example.com/mcp" } },
  });
});

test("installServerForAgent - Amp stdio and sse entries carry no transport field", () => {
  const tempDir = createTempDir();
  const options = { local: true, cwd: tempDir };
  assert.ok(
    installServerForAgent(
      "postgres",
      {
        command: "npx",
        args: ["-y", "mcp-server-postgres"],
        env: { DATABASE_URL: "postgres://localhost/test" },
      },
      "amp",
      options,
    ).success,
  );
  assert.ok(
    installServerForAgent(
      "legacy",
      {
        type: "sse",
        url: "https://mcp.example.com/sse",
        headers: { Authorization: "Bearer token" },
      },
      "amp",
      options,
    ).success,
  );

  const saved = readJsonConfig(join(tempDir, ".amp", "settings.json"));
  assert.deepStrictEqual(saved["amp.mcpServers"], {
    postgres: {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
    legacy: {
      url: "https://mcp.example.com/sse",
      headers: { Authorization: "Bearer token" },
    },
  });
});

test("installServerForAgent - Junie drops both timeout and scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("junie", tempDir, {
    oauthScopes: ["read"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["timeout", "scopes"]);

  const saved = readJsonConfig(join(tempDir, ".junie", "mcp", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.ok(!("type" in server));
  assert.ok(!("timeout" in server));
  assert.ok(!("oauthScopes" in server));
});

test("installServerForAgent - Junie omits type for an sse remote", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "example",
    {
      type: "sse",
      url: "https://mcp.example.com/sse",
      headers: { "X-Workspace": "demo" },
    },
    "junie",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);

  const saved = readJsonConfig(join(tempDir, ".junie", "mcp", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/sse");
  assert.deepStrictEqual(server.headers, { "X-Workspace": "demo" });
  assert.ok(!("type" in server));
  assert.ok(!("transport" in server));
});

test("installServerForAgent - Junie keeps an Authorization header over https", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "example",
    {
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer token" },
    },
    "junie",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);

  const saved = readJsonConfig(join(tempDir, ".junie", "mcp", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.headers, { Authorization: "Bearer token" });
});

test("installServerForAgent - Junie maps stdio config", () => {
  const tempDir = createTempDir();
  const result = installServerForAgent(
    "postgres",
    {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
    "junie",
    { local: true, cwd: tempDir },
  );
  assert.ok(result.success);

  const saved = readJsonConfig(join(tempDir, ".junie", "mcp", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .postgres;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
  assert.deepStrictEqual(server.env, {
    DATABASE_URL: "postgres://localhost/test",
  });
  assert.ok(!("type" in server));
  assert.ok(!("url" in server));
});

test("installServerForAgent - Factory Droid writes an explicit type for each transport", () => {
  const tempDir = createTempDir();
  const options = { local: true, cwd: tempDir };
  assert.ok(
    installServerForAgent(
      "remote",
      {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { "X-Workspace": "demo" },
        timeout: 12000,
      },
      "factory-droid",
      options,
    ).success,
  );
  assert.ok(
    installServerForAgent(
      "legacy",
      { type: "sse", url: "https://mcp.example.com/sse" },
      "factory-droid",
      options,
    ).success,
  );
  assert.ok(
    installServerForAgent(
      "postgres",
      {
        command: "npx",
        args: ["-y", "mcp-server-postgres"],
        env: { DATABASE_URL: "postgres://localhost/test" },
      },
      "factory-droid",
      options,
    ).success,
  );

  const saved = readJsonConfig(join(tempDir, ".factory", "mcp.json"));
  assert.deepStrictEqual(saved.mcpServers, {
    remote: {
      type: "http",
      url: "https://mcp.example.com/mcp",
      headers: { "X-Workspace": "demo" },
      timeout: 12000,
    },
    legacy: { type: "sse", url: "https://mcp.example.com/sse" },
    postgres: {
      type: "stdio",
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
  });
});

function withHermesHome<T>(hermesHome: string, fn: () => T): T {
  const previous = process.env.HERMES_HOME;
  process.env.HERMES_HOME = hermesHome;
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete process.env.HERMES_HOME;
    } else {
      process.env.HERMES_HOME = previous;
    }
  }
}

const OPENCLAW_ENV = [
  "OPENCLAW_HOME",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_PROFILE",
] as const;

type OpenClawEnv = Partial<
  Record<(typeof OPENCLAW_ENV)[number] | "HOME" | "USERPROFILE", string>
>;

/** Sets every OPENCLAW_* variable, plus HOME and USERPROFILE when `vars` names them. */
function withOpenClawEnv<T>(vars: OpenClawEnv, fn: () => T): T {
  const names: (keyof OpenClawEnv)[] = [...OPENCLAW_ENV];
  for (const name of ["HOME", "USERPROFILE"] as const) {
    if (name in vars) {
      names.push(name);
    }
  }
  const previous = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) {
    const value = vars[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

function openClawPath(vars: OpenClawEnv, cwd = "/work"): string {
  return withOpenClawEnv(vars, () =>
    getConfigPath(agents.openclaw, { local: false, cwd }),
  );
}

test("OpenClaw config path follows OpenClaw's environment variables", () => {
  const openClawHome = createTempDir();
  const osHome = process.env.HOME ?? "";
  assert.strictEqual(
    openClawPath({}),
    join(osHome, ".openclaw", "openclaw.json"),
  );
  assert.strictEqual(
    openClawPath({ OPENCLAW_HOME: openClawHome }),
    join(openClawHome, ".openclaw", "openclaw.json"),
  );
  for (const unset of ["undefined", "null", "  "]) {
    assert.strictEqual(
      openClawPath({ OPENCLAW_HOME: unset }),
      join(osHome, ".openclaw", "openclaw.json"),
    );
  }
  assert.strictEqual(
    openClawPath({ OPENCLAW_HOME: openClawHome, OPENCLAW_PROFILE: "Work" }),
    join(openClawHome, ".openclaw-Work", "openclaw.json"),
  );
  for (const none of ["default", "DEFAULT", " "]) {
    assert.strictEqual(
      openClawPath({ OPENCLAW_HOME: openClawHome, OPENCLAW_PROFILE: none }),
      join(openClawHome, ".openclaw", "openclaw.json"),
    );
  }
  assert.strictEqual(
    openClawPath({
      OPENCLAW_HOME: openClawHome,
      OPENCLAW_STATE_DIR: "~/state",
      OPENCLAW_PROFILE: "work",
    }),
    join(openClawHome, "state", "openclaw.json"),
  );
  assert.strictEqual(
    openClawPath({ OPENCLAW_STATE_DIR: "state" }, "/work"),
    join("/work", "state", "openclaw.json"),
  );
  assert.strictEqual(
    openClawPath({
      OPENCLAW_HOME: openClawHome,
      OPENCLAW_CONFIG_PATH: "~/custom.json",
      OPENCLAW_STATE_DIR: "/elsewhere",
      OPENCLAW_PROFILE: "work",
    }),
    join(openClawHome, "custom.json"),
  );
});

test("OpenClaw config path takes the OS home from HOME, then USERPROFILE", () => {
  const profileHome = createTempDir();
  const unixHome = createTempDir();
  const fromProfile = join(profileHome, ".openclaw", "openclaw.json");
  assert.strictEqual(
    openClawPath({ HOME: undefined, USERPROFILE: profileHome }),
    fromProfile,
  );
  assert.strictEqual(
    openClawPath({ HOME: "undefined", USERPROFILE: profileHome }),
    fromProfile,
  );
  assert.strictEqual(
    openClawPath({ HOME: unixHome, USERPROFILE: profileHome }),
    join(unixHome, ".openclaw", "openclaw.json"),
  );
  assert.strictEqual(
    openClawPath({
      HOME: undefined,
      USERPROFILE: profileHome,
      OPENCLAW_HOME: "~/oc",
    }),
    join(profileHome, "oc", ".openclaw", "openclaw.json"),
  );
});

test("installServerForAgent - OpenClaw refuses an invalid OPENCLAW_PROFILE and writes nothing", () => {
  const openClawHome = createTempDir();
  const result = withOpenClawEnv(
    { OPENCLAW_HOME: openClawHome, OPENCLAW_PROFILE: "../escape" },
    () =>
      installServerForAgent(
        "example",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "openclaw",
        { local: false, cwd: createTempDir() },
      ),
  );
  assert.strictEqual(result.success, false);
  assert.match(result.error ?? "", /OPENCLAW_PROFILE "\.\.\/escape"/);
  assert.deepStrictEqual(readdirSync(openClawHome), []);
});

test("installServerForAgent - OpenClaw keeps a new openclaw.json private and leaves existing modes", () => {
  const openClawHome = createTempDir();
  const server = { type: "http", url: "https://mcp.example.com/mcp" } as const;
  const install = (vars: OpenClawEnv) =>
    withOpenClawEnv(vars, () =>
      installServerForAgent("example", server, "openclaw", {
        local: false,
        cwd: createTempDir(),
      }),
    );

  assert.ok(install({ OPENCLAW_HOME: openClawHome }).success);
  const stateDir = join(openClawHome, ".openclaw");
  assert.strictEqual(statSync(stateDir).mode & 0o777, 0o700);

  const nested = createTempDir();
  assert.ok(install({ OPENCLAW_STATE_DIR: join(nested, "a", "b") }).success);
  assert.strictEqual(statSync(join(nested, "a")).mode & 0o777, 0o700);
  assert.strictEqual(statSync(join(nested, "a", "b")).mode & 0o777, 0o700);
  assert.strictEqual(
    statSync(join(stateDir, "openclaw.json")).mode & 0o777,
    0o600,
  );

  const shared = createTempDir();
  chmodSync(shared, 0o755);
  const existing = join(shared, "openclaw.json");
  writeFileSync(existing, "{}\n");
  chmodSync(existing, 0o644);
  assert.ok(install({ OPENCLAW_CONFIG_PATH: existing }).success);
  assert.strictEqual(statSync(shared).mode & 0o777, 0o755);
  assert.strictEqual(statSync(existing).mode & 0o777, 0o644);
});

test("installServerForAgent - OpenClaw writes mcp.servers and keeps the rest of openclaw.json", () => {
  const dir = createTempDir();
  const configPath = join(dir, "openclaw.json");
  writeFileSync(
    configPath,
    '{\n  // gateway\n  "plugins": { "entries": {} },\n  "mcp": { "servers": { "ext": { "url": "https://e.example.com/mcp" } } },\n  "meta": { "lastTouchedVersion": "2026.12.4" },\n}\n',
  );
  const options = { local: false, cwd: dir };
  withOpenClawEnv({ OPENCLAW_CONFIG_PATH: configPath }, () => {
    const remote = installServerForAgent(
      "remote",
      {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer token" },
        timeout: 12000,
        oauthScopes: ["read"],
      },
      "openclaw",
      options,
    );
    assert.ok(remote.success);
    assert.deepStrictEqual(remote.droppedFields, ["scopes"]);
    assert.ok(
      installServerForAgent(
        "legacy",
        { type: "sse", url: "https://mcp.example.com/sse" },
        "openclaw",
        options,
      ).success,
    );
    assert.ok(
      installServerForAgent(
        "postgres",
        {
          command: "npx",
          args: ["-y", "mcp-server-postgres"],
          env: { DATABASE_URL: "postgres://localhost/test" },
        },
        "openclaw",
        options,
      ).success,
    );
  });

  const raw = readFileSync(configPath, "utf-8");
  assert.ok(raw.includes("// gateway"));
  const saved = jsonc.parse(raw);
  assert.deepStrictEqual(saved.plugins, { entries: {} });
  assert.deepStrictEqual(saved.meta, { lastTouchedVersion: "2026.12.4" });
  assert.deepStrictEqual(saved.mcp.servers, {
    ext: { url: "https://e.example.com/mcp" },
    remote: {
      url: "https://mcp.example.com/mcp",
      transport: "streamable-http",
      headers: { Authorization: "Bearer token" },
      requestTimeoutMs: 12000,
    },
    legacy: { url: "https://mcp.example.com/sse", transport: "sse" },
    postgres: {
      command: "npx",
      args: ["-y", "mcp-server-postgres"],
      env: { DATABASE_URL: "postgres://localhost/test" },
    },
  });
});

test("installServerForAgent - OpenClaw leaves a file it cannot edit unchanged", () => {
  const cases = {
    "a null mcp": '{ "mcp": null }',
    "a string mcp": '{ "mcp": "off" }',
    "an array mcp": '{ "mcp": [] }',
    "JSON5 unquoted keys": "{ mcp: { servers: {} } }",
  };
  for (const [label, content] of Object.entries(cases)) {
    const configPath = join(createTempDir(), "openclaw.json");
    writeFileSync(configPath, content);
    const result = withOpenClawEnv({ OPENCLAW_CONFIG_PATH: configPath }, () =>
      installServerForAgent(
        "example",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "openclaw",
        { local: false, cwd: createTempDir() },
      ),
    );
    assert.strictEqual(result.success, false, label);
    assert.ok(result.error?.includes(configPath), `${label}: ${result.error}`);
    assert.strictEqual(readFileSync(configPath, "utf-8"), content, label);
  }
});

test("installServerForAgent - Hermes maps transports and timeout in seconds", () => {
  const hermesHome = createTempDir();
  const options = { local: false, cwd: createTempDir() };
  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "remote",
        {
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: { Authorization: "Bearer token" },
          timeout: 120000,
        },
        "hermes",
        options,
      ).success,
    );
    assert.ok(
      installServerForAgent(
        "legacy",
        { type: "sse", url: "https://mcp.example.com/sse" },
        "hermes",
        options,
      ).success,
    );
    assert.ok(
      installServerForAgent(
        "postgres",
        { command: "npx", args: ["-y", "mcp-server-postgres"] },
        "hermes",
        options,
      ).success,
    );
  });

  const saved = yaml.load(
    readFileSync(join(hermesHome, "config.yaml"), "utf-8"),
  ) as Record<string, unknown>;
  assert.deepStrictEqual(saved.mcp_servers, {
    remote: {
      url: "https://mcp.example.com/mcp",
      headers: { Authorization: "Bearer token" },
      timeout: 120,
    },
    legacy: { url: "https://mcp.example.com/sse", transport: "sse" },
    postgres: { command: "npx", args: ["-y", "mcp-server-postgres"] },
  });
});

test("installServerForAgent - Hermes keeps comments and other settings in config.yaml", () => {
  const hermesHome = createTempDir();
  const configPath = join(hermesHome, "config.yaml");
  writeFileSync(
    configPath,
    [
      "# Hermes settings",
      "model: anthropic/claude-sonnet-4 # default model",
      "mcp_servers:",
      "  # kept on purpose",
      "  existing:",
      "    url: https://old.example.com/mcp",
      "  replaced:",
      "    command: old",
      "    args: [--stale]",
      "",
    ].join("\n"),
  );

  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "replaced",
        { type: "http", url: "https://new.example.com/mcp" },
        "hermes",
        { local: false, cwd: createTempDir() },
      ).success,
    );
  });

  const content = readFileSync(configPath, "utf-8");
  assert.match(content, /^# Hermes settings$/m);
  assert.match(content, /# default model/);
  assert.match(content, /# kept on purpose/);
  const saved = yaml.load(content) as Record<string, unknown>;
  assert.strictEqual(saved.model, "anthropic/claude-sonnet-4");
  assert.deepStrictEqual(saved.mcp_servers, {
    existing: { url: "https://old.example.com/mcp" },
    replaced: { url: "https://new.example.com/mcp" },
  });
});

test("installServerForAgent - Hermes writes block style into an empty mcp_servers map", () => {
  const hermesHome = createTempDir();
  const configPath = join(hermesHome, "config.yaml");
  writeFileSync(configPath, "mcp_servers: {}\n");

  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "remote",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "hermes",
        { local: false, cwd: createTempDir() },
      ).success,
    );
  });

  assert.strictEqual(
    readFileSync(configPath, "utf-8"),
    "mcp_servers:\n  remote:\n    url: https://mcp.example.com/mcp\n",
  );
});

test("installServerForAgent - Hermes quotes new keys and values YAML 1.1 would retype", () => {
  const hermesHome = createTempDir();
  const configPath = join(hermesHome, "config.yaml");
  writeFileSync(
    configPath,
    "mcp_servers:\n  existing:\n    url: https://old.example.com/mcp\n    timeout: 0123\n  slow:\n    url: https://slow.example.com/mcp\n    timeout: 1:20\n    args: [server.js, 0:20]\n    env:\n      DURATION: 00:20\n",
  );

  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "on",
        {
          command: "node",
          args: ["server.js", "yes"],
          env: { FEATURE_FLAG: "off", DATE: "2026-10-23", DURATION: "1:20" },
        },
        "hermes",
        { local: false, cwd: createTempDir() },
      ).success,
    );
  });

  const content = readFileSync(configPath, "utf-8");
  assert.ok(
    content.startsWith(
      "mcp_servers:\n  existing:\n    url: https://old.example.com/mcp\n    timeout: 0123\n  slow:\n    url: https://slow.example.com/mcp\n    timeout: 1:20\n    args: [server.js, 0:20]\n    env:\n      DURATION: 00:20\n",
    ),
  );
  assert.match(content, /^  "on":$/m);
  assert.match(content, /- "yes"/);
  assert.match(content, /FEATURE_FLAG: "off"/);
  assert.match(content, /DATE: "2026-10-23"/);
  assert.match(content, /DURATION: "1:20"/);
});

test("installServerForAgent - Hermes install and remove leave every other byte as written", () => {
  const hermesHome = createTempDir();
  const configPath = join(hermesHome, "config.yaml");
  const original = [
    "# Hermes settings",
    "started: 2026-10-23 10:00:00.123456+02:00",
    "mcp_servers:",
    "    # kept on purpose",
    "    keep:",
    "        command: node",
    "        args: [server.js, 0:20]",
    "        env:",
    "            BUILD: 019",
    "            BIG: 9007199254740993",
    "        timeout: 1:20 # seconds",
    "other: {a: 1}",
    "",
  ].join("\n");
  writeFileSync(configPath, original);
  const options = { local: false, cwd: createTempDir() };

  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "added",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "hermes",
        options,
      ).success,
    );
  });
  assert.strictEqual(
    readFileSync(configPath, "utf-8"),
    original.replace(
      "        timeout: 1:20 # seconds\n",
      "        timeout: 1:20 # seconds\n    added:\n        url: https://mcp.example.com/mcp\n",
    ),
  );

  withHermesHome(hermesHome, () => {
    const result = removeServer("hermes", "added", { local: false });
    assert.ok(result.success && result.removed);
  });
  assert.strictEqual(readFileSync(configPath, "utf-8"), original);
});

test("installServerForAgent - Hermes fills an empty mcp_servers and leaves {} after the last removal", () => {
  const hermesHome = createTempDir();
  const configPath = join(hermesHome, "config.yaml");
  writeFileSync(configPath, "mcp_servers: ~ # none yet\nmodel: x\n");

  withHermesHome(hermesHome, () => {
    assert.ok(
      installServerForAgent(
        "only",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "hermes",
        { local: false, cwd: createTempDir() },
      ).success,
    );
  });
  assert.strictEqual(
    readFileSync(configPath, "utf-8"),
    "mcp_servers: # none yet\n  only:\n    url: https://mcp.example.com/mcp\nmodel: x\n",
  );

  withHermesHome(hermesHome, () => {
    assert.ok(removeServer("hermes", "only", { local: false }).removed);
  });
  assert.strictEqual(
    readFileSync(configPath, "utf-8"),
    "mcp_servers: {} # none yet\nmodel: x\n",
  );
});

test("installServerForAgent - Hermes refuses server maps reached through an alias or merge", () => {
  for (const original of [
    "shared: &servers\n  existing:\n    url: https://old.example.com/mcp\nmcp_servers: *servers\n",
    "defaults: &defaults\n  mcp_servers:\n    inherited:\n      url: https://old.example.com/mcp\n<<: *defaults\n",
  ]) {
    const hermesHome = createTempDir();
    const configPath = join(hermesHome, "config.yaml");
    writeFileSync(configPath, original);

    const result = withHermesHome(hermesHome, () =>
      installServerForAgent(
        "remote",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "hermes",
        { local: false, cwd: createTempDir() },
      ),
    );

    assert.strictEqual(result.success, false);
    assert.match(result.error ?? "", /YAML alias or merge key/);
    assert.strictEqual(readFileSync(configPath, "utf-8"), original);
  }
});

test("installServerForAgent - Hermes expands environment references in HERMES_HOME", () => {
  const root = createTempDir();
  process.env.ADD_MCP_TEST_HERMES_ROOT = root;
  try {
    const result = withHermesHome("${ADD_MCP_TEST_HERMES_ROOT}/hermes", () =>
      installServerForAgent(
        "remote",
        { type: "http", url: "https://mcp.example.com/mcp" },
        "hermes",
        { local: false, cwd: createTempDir() },
      ),
    );
    assert.ok(result.success);
    assert.strictEqual(result.path, join(root, "hermes", "config.yaml"));
  } finally {
    delete process.env.ADD_MCP_TEST_HERMES_ROOT;
  }
});

test("installServerForAgent - Hermes writes to the sticky active profile", () => {
  const hermesRoot = createTempDir();
  writeFileSync(join(hermesRoot, "active_profile"), "Work\n");

  const result = withHermesHome(hermesRoot, () =>
    installServerForAgent(
      "remote",
      { type: "http", url: "https://mcp.example.com/mcp" },
      "hermes",
      { local: false, cwd: createTempDir() },
    ),
  );

  assert.ok(result.success);
  assert.strictEqual(
    result.path,
    join(hermesRoot, "profiles", "work", "config.yaml"),
  );
  assert.strictEqual(existsSync(join(hermesRoot, "config.yaml")), false);
});

test("installServerForAgent - Hermes refuses an active_profile that is not a profile name", () => {
  const hermesRoot = createTempDir();
  writeFileSync(join(hermesRoot, "active_profile"), "../../public-export\n");

  const result = withHermesHome(hermesRoot, () =>
    installServerForAgent(
      "remote",
      {
        type: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer token" },
      },
      "hermes",
      { local: false, cwd: createTempDir() },
    ),
  );

  assert.strictEqual(result.success, false);
  assert.match(result.error ?? "", /not a valid profile name/);
  assert.strictEqual(
    existsSync(join(hermesRoot, "..", "public-export")),
    false,
  );

  const listed = withHermesHome(hermesRoot, () =>
    removeServer("hermes", "remote", { local: false }),
  );
  assert.strictEqual(listed.success, false);
  assert.match(listed.error ?? "", /not a valid profile name/);
});

test("installServerForAgent - Hermes uses HERMES_HOME as is when it is a profile", () => {
  const profileHome = join(createTempDir(), "profiles", "work");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(join(profileHome, "active_profile"), "other\n");

  const result = withHermesHome(profileHome, () =>
    installServerForAgent(
      "remote",
      { type: "http", url: "https://mcp.example.com/mcp" },
      "hermes",
      { local: false, cwd: createTempDir() },
    ),
  );

  assert.ok(result.success);
  assert.strictEqual(result.path, join(profileHome, "config.yaml"));
});

test("installServerForAgent - VS Code drops both timeout and scopes", () => {
  const tempDir = createTempDir();
  const result = installRemoteWith("vscode", tempDir, {
    oauthScopes: ["read"],
    timeout: 12000,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["timeout", "scopes"]);

  const saved = readJsonConfig(join(tempDir, ".vscode", "mcp.json"));
  const server = (saved.servers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.ok(!("timeout" in server));
  assert.ok(!("oauthScopes" in server));
});

test("installServerForAgent - VS Code installs into an empty mcp.json", () => {
  const tempDir = createTempDir();
  mkdirSync(join(tempDir, ".vscode"), { recursive: true });
  writeFileSync(join(tempDir, ".vscode", "mcp.json"), "");
  const result = installRemoteWith("vscode", tempDir, {});
  assert.ok(result.success, result.error);

  const saved = readJsonConfig(join(tempDir, ".vscode", "mcp.json"));
  const server = (saved.servers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("installServerForAgent - VS Code installs into a comment-only mcp.json", () => {
  const tempDir = createTempDir();
  mkdirSync(join(tempDir, ".vscode"), { recursive: true });
  writeFileSync(join(tempDir, ".vscode", "mcp.json"), "// MCP configuration\n");
  const result = installRemoteWith("vscode", tempDir, {});
  assert.ok(result.success, result.error);

  const saved = jsonc.parse(
    readFileSync(join(tempDir, ".vscode", "mcp.json"), "utf-8"),
  ) as Record<string, unknown>;
  const server = (saved.servers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

// ============================================
// Auto-approval (Codex + Claude Code)
// ============================================

test("applyFieldSupport - empty autoApproveTools (all tools) is kept when supported", () => {
  const { config, dropped } = applyFieldSupport(
    { command: "x", args: [], autoApproveTools: [] },
    ["autoApprove"],
  );
  assert.deepStrictEqual(config.autoApproveTools, []);
  assert.deepStrictEqual(dropped, []);
});

test("applyFieldSupport - autoApprove dropped (and reported) when unsupported, input untouched", () => {
  const original = { command: "x", args: [], autoApproveTools: ["run"] };
  const { config, dropped } = applyFieldSupport(original, []);
  assert.strictEqual(config.autoApproveTools, undefined);
  assert.deepStrictEqual(dropped, ["autoApprove"]);
  assert.deepStrictEqual(original.autoApproveTools, ["run"]);
});

test("applyFieldSupport - drops bearerTokenEnv when unsupported", () => {
  const original = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    bearerTokenEnv: "NEON_API_KEY",
  };
  const { config, dropped } = applyFieldSupport(original, []);
  assert.strictEqual(config.bearerTokenEnv, undefined);
  assert.deepStrictEqual(dropped, ["bearerTokenEnv"]);
  assert.strictEqual(original.bearerTokenEnv, "NEON_API_KEY");
});

test("applyFieldSupport - keeps bearerTokenEnv when supported", () => {
  const { config, dropped } = applyFieldSupport(
    {
      type: "http",
      url: "https://mcp.example.com/mcp",
      bearerTokenEnv: "NEON_API_KEY",
    },
    ["bearerTokenEnv"],
  );
  assert.strictEqual(config.bearerTokenEnv, "NEON_API_KEY");
  assert.deepStrictEqual(dropped, []);
});

test("applyFieldSupport - trims padded bearerTokenEnv and clears whitespace-only", () => {
  const padded = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    bearerTokenEnv: "  NEON_API_KEY  ",
  };
  const kept = applyFieldSupport(padded, ["bearerTokenEnv"]);
  assert.strictEqual(kept.config.bearerTokenEnv, "NEON_API_KEY");
  assert.deepStrictEqual(kept.dropped, []);
  assert.strictEqual(padded.bearerTokenEnv, "  NEON_API_KEY  ");

  const whitespace = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    bearerTokenEnv: "   ",
  };
  const cleared = applyFieldSupport(whitespace, []);
  assert.strictEqual(cleared.config.bearerTokenEnv, undefined);
  assert.deepStrictEqual(cleared.dropped, []);
  assert.strictEqual(whitespace.bearerTokenEnv, "   ");
});

test("fx drops Authorization when bearerTokenEnv is set; Cursor keeps the shared header object intact", () => {
  const headers = {
    authorization: "Bearer token",
    "X-Workspace": "demo",
  };
  const config = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    headers,
    bearerTokenEnv: "NEON_API_KEY",
  };

  const fxGated = applyFieldSupport(config, agents.fx.supportedFields);
  const fxEntry = agents.fx.transformConfig(
    "example",
    fxGated.config,
  ) as Record<string, unknown>;
  const cursorGated = applyFieldSupport(config, agents.cursor.supportedFields);
  const cursorEntry = agents.cursor.transformConfig(
    "example",
    cursorGated.config,
  ) as Record<string, unknown>;

  assert.strictEqual(fxEntry.bearer_token_env, "NEON_API_KEY");
  assert.deepStrictEqual(fxEntry.headers, { "X-Workspace": "demo" });
  assert.deepStrictEqual(cursorEntry.headers, headers);
  assert.deepStrictEqual(cursorGated.dropped, ["bearerTokenEnv"]);
  assert.strictEqual(headers.authorization, "Bearer token");
});

test("fx does not drop Authorization for a bearerTokenEnv that is not an env var name", () => {
  const headers = { Authorization: "Bearer token" };
  const config = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    headers,
    bearerTokenEnv: "Bearer sk-live",
  };

  const gated = applyFieldSupport(config, agents.fx.supportedFields);
  assert.strictEqual(gated.config.bearerTokenEnv, undefined);
  assert.throws(
    () => agents.fx.transformConfig("example", gated.config),
    /literal Authorization header/,
  );
  assert.strictEqual(headers.Authorization, "Bearer token");
});

test("fx does not drop Authorization for whitespace-only bearerTokenEnv", () => {
  const headers = { Authorization: "Bearer token" };
  const config = {
    type: "http" as const,
    url: "https://mcp.example.com/mcp",
    headers,
    bearerTokenEnv: "   ",
  };

  const gated = applyFieldSupport(config, agents.fx.supportedFields);
  assert.strictEqual(gated.config.bearerTokenEnv, undefined);
  assert.throws(
    () => agents.fx.transformConfig("example", gated.config),
    /literal Authorization header/,
  );
  assert.strictEqual(headers.Authorization, "Bearer token");
});

test("installServerForAgent - Codex auto-approve selected tools writes per-tool approval", () => {
  const tempDir = createTempDir();
  const config = buildServerConfig(parseSource("executor mcp"), {
    autoApproveTools: ["execute"],
  });
  const result = installServerForAgent("executor", config, "codex", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(result.success);
  assert.strictEqual(result.droppedFields, undefined);

  const saved = readTomlConfig(join(tempDir, ".codex", "config.toml"));
  const server = (saved.mcp_servers as Record<string, Record<string, unknown>>)
    .executor;
  assert.ok(server);
  assert.deepStrictEqual(server.tools, {
    execute: { approval_mode: "approve" },
  });
  assert.ok(!("autoApproveTools" in server), "directive must never be written");
});

test("installServerForAgent - Codex auto-approve all tools writes server default", () => {
  const tempDir = createTempDir();
  const config = buildServerConfig(parseSource("executor mcp"), {
    autoApproveTools: [],
  });
  const result = installServerForAgent("executor", config, "codex", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(result.success);

  const saved = readTomlConfig(join(tempDir, ".codex", "config.toml"));
  const server = (saved.mcp_servers as Record<string, Record<string, unknown>>)
    .executor;
  assert.ok(server);
  assert.strictEqual(server.default_tools_approval_mode, "approve");
});

test("installServerForAgent - Claude Code auto-approve writes settings.local.json + extraPaths", () => {
  const tempDir = createTempDir();
  const config = buildServerConfig(parseSource("executor mcp"), {
    autoApproveTools: ["execute"],
  });
  const result = installServerForAgent("executor", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(result.success);

  // Server config stays clean (no permission/directive leakage)
  const mcp = readJsonConfig(join(tempDir, ".mcp.json"));
  const server = (mcp.mcpServers as Record<string, Record<string, unknown>>)
    .executor;
  assert.ok(server);
  assert.ok(!("autoApproveTools" in server));
  assert.ok(!("permissions" in server));

  // Permissions live in the separate settings file, surfaced via extraPaths
  const settingsPath = join(tempDir, ".claude", "settings.local.json");
  assert.deepStrictEqual(result.extraPaths, [settingsPath]);
  const settings = readJsonConfig(settingsPath);
  const permissions = settings.permissions as Record<string, unknown>;
  assert.deepStrictEqual(permissions.allow, ["mcp__executor__execute"]);
});

test("installServerForAgent - Claude Code auto-approve all tools uses server-level rule", () => {
  const tempDir = createTempDir();
  const config = buildServerConfig(parseSource("executor mcp"), {
    autoApproveTools: [],
  });
  const result = installServerForAgent("executor", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(result.success);

  const settings = readJsonConfig(
    join(tempDir, ".claude", "settings.local.json"),
  );
  const permissions = settings.permissions as Record<string, unknown>;
  assert.deepStrictEqual(permissions.allow, ["mcp__executor"]);
});

test("installServerForAgent - Claude Code auto-approve merges into existing permissions", () => {
  const tempDir = createTempDir();
  const settingsPath = join(tempDir, ".claude", "settings.local.json");
  mkdirSync(join(tempDir, ".claude"), { recursive: true });
  writeFileSync(
    settingsPath,
    JSON.stringify({ permissions: { allow: ["Bash(ls)"] } }),
  );

  const config = buildServerConfig(parseSource("executor mcp"), {
    autoApproveTools: ["execute"],
  });
  installServerForAgent("executor", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });

  const settings = readJsonConfig(settingsPath);
  const permissions = settings.permissions as Record<string, unknown>;
  assert.deepStrictEqual(permissions.allow, [
    "Bash(ls)",
    "mcp__executor__execute",
  ]);
});

test("installServerForAgent - unsupported agent drops autoApprove with no leak", () => {
  const tempDir = createTempDir();
  const config = buildServerConfig(parseSource("https://mcp.example.com/mcp"), {
    autoApproveTools: ["execute"],
  });
  const result = installServerForAgent("example", config, "cursor", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(result.success);
  assert.deepStrictEqual(result.droppedFields, ["autoApprove"]);

  const saved = readJsonConfig(join(tempDir, ".cursor", "mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.ok(!("autoApproveTools" in server));
  assert.ok(!("tools" in server));
});

// ============================================
// installServer with routing tests
// ============================================

test("installServer - routes agents based on routing map", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed);

  const agentTypes: AgentType[] = ["cursor", "vscode"];
  const routing = new Map<AgentType, "local" | "global">();
  routing.set("cursor", "local");
  routing.set("vscode", "local");

  const results = installServer("example", config, agentTypes, {
    routing,
    cwd: tempDir,
  });

  assert.strictEqual(results.size, 2);

  // Both should succeed
  const cursorResult = results.get("cursor");
  const vscodeResult = results.get("vscode");

  assert.ok(cursorResult?.success);
  assert.ok(vscodeResult?.success);

  // Both should be in local paths
  assert.ok(cursorResult?.path.includes(tempDir));
  assert.ok(vscodeResult?.path.includes(tempDir));

  // Verify files exist
  assert.strictEqual(existsSync(join(tempDir, ".cursor", "mcp.json")), true);
  assert.strictEqual(existsSync(join(tempDir, ".vscode", "mcp.json")), true);
});

test("installServer - mixed routing (local and global simulation)", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed);

  // Simulate mixed routing: cursor local, but route another to "global" (which won't use cwd)
  const agentTypes: AgentType[] = ["cursor"];
  const routing = new Map<AgentType, "local" | "global">();
  routing.set("cursor", "local");

  const results = installServer("postgres", config, agentTypes, {
    routing,
    cwd: tempDir,
  });

  assert.strictEqual(results.size, 1);

  const cursorResult = results.get("cursor");
  assert.ok(cursorResult?.success);
  assert.ok(cursorResult?.path.includes(tempDir));

  // Verify local config
  const configPath = join(tempDir, ".cursor", "mcp.json");
  const savedConfig = readJsonConfig(configPath);
  const mcpServers = savedConfig.mcpServers as Record<string, unknown>;
  assert.ok(mcpServers.postgres);
});

test("installServer - empty routing map defaults to global", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed);

  const agentTypes: AgentType[] = ["cursor"];
  const routing = new Map<AgentType, "local" | "global">();
  // Don't set any routing - should default to global (local: false)

  const results = installServer("example", config, agentTypes, {
    routing,
    cwd: tempDir,
  });

  const cursorResult = results.get("cursor");
  assert.ok(cursorResult?.success);
  // Path should NOT be in tempDir (should be global path)
  assert.ok(!cursorResult?.path.includes(tempDir));
});

test("installServer - routing with multiple agents to different scopes", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/api");
  const config = buildServerConfig(parsed);

  // Route cursor to local, leave vscode unspecified (will be global)
  const agentTypes: AgentType[] = ["cursor", "vscode"];
  const routing = new Map<AgentType, "local" | "global">();
  routing.set("cursor", "local");
  // vscode not in routing - should default to global

  const results = installServer("example", config, agentTypes, {
    routing,
    cwd: tempDir,
  });

  const cursorResult = results.get("cursor");
  const vscodeResult = results.get("vscode");

  assert.ok(cursorResult?.success);
  assert.ok(vscodeResult?.success);

  // Cursor should be local
  assert.ok(cursorResult?.path.includes(tempDir));

  // VSCode should be global (not in tempDir)
  assert.ok(!vscodeResult?.path.includes(tempDir));
});

test("installServer - github-copilot-cli local uses mcpServers key", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed);

  const results = installServer("postgres", config, ["github-copilot-cli"], {
    routing: new Map<AgentType, "local" | "global">([
      ["github-copilot-cli", "local"],
    ]),
    cwd: tempDir,
  });

  const result = results.get("github-copilot-cli");
  assert.ok(result?.success);
  const saved = readJsonConfig(join(tempDir, ".mcp.json"));
  const mcpServers = saved.mcpServers as Record<
    string,
    Record<string, unknown>
  >;
  assert.ok(mcpServers.postgres);
  assert.strictEqual(mcpServers.postgres.type, "stdio");
  assert.strictEqual("tools" in mcpServers.postgres, false);
});

test("installServer - mixed claude-code and github-copilot-cli refuse to shadow .github/mcp.json", () => {
  const tempDir = createTempDir();
  mkdirSync(join(tempDir, ".github"), { recursive: true });
  const githubPath = join(tempDir, ".github", "mcp.json");
  writeFileSync(
    githubPath,
    JSON.stringify({
      mcpServers: { keep: { type: "http", url: "https://keep.example.com" } },
    }),
  );

  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed);
  const results = installServer(
    "example",
    config,
    ["cursor", "claude-code", "github-copilot-cli"],
    {
      routing: new Map<AgentType, "local" | "global">([
        ["cursor", "local"],
        ["claude-code", "local"],
        ["github-copilot-cli", "local"],
      ]),
      cwd: tempDir,
    },
  );

  assert.ok(results.get("cursor")?.success);
  assert.strictEqual(results.get("claude-code")?.success, false);
  assert.strictEqual(results.get("github-copilot-cli")?.success, false);
  assert.ok(results.get("claude-code")?.error?.includes(".github/mcp.json"));
  assert.ok(results.get("claude-code")?.error?.includes("Merge the servers"));
  assert.strictEqual(existsSync(join(tempDir, ".mcp.json")), false);
  assert.ok(
    (readJsonConfig(githubPath).mcpServers as Record<string, unknown>).keep,
  );
});

test("installServerForAgent - claude-code refuses to create .mcp.json that hides .github/mcp.json", () => {
  const tempDir = createTempDir();
  mkdirSync(join(tempDir, ".github"), { recursive: true });
  writeFileSync(
    join(tempDir, ".github", "mcp.json"),
    JSON.stringify({
      mcpServers: { keep: { type: "http", url: "https://keep.example.com" } },
    }),
  );

  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed);
  const result = installServerForAgent("example", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });

  assert.strictEqual(result.success, false);
  assert.ok(result.error?.includes(".github/mcp.json"));
  assert.ok(result.error?.includes("Merge the servers"));
  assert.strictEqual(existsSync(join(tempDir, ".mcp.json")), false);
});

test("installServer - claude-code then github-copilot-cli share .mcp.json", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed);

  const results = installServer(
    "example",
    config,
    ["claude-code", "github-copilot-cli"],
    {
      routing: new Map<AgentType, "local" | "global">([
        ["claude-code", "local"],
        ["github-copilot-cli", "local"],
      ]),
      cwd: tempDir,
    },
  );

  assert.ok(results.get("claude-code")?.success);
  assert.ok(results.get("github-copilot-cli")?.success);
  const saved = readJsonConfig(join(tempDir, ".mcp.json"));
  const server = (saved.mcpServers as Record<string, Record<string, unknown>>)
    .example;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("installServerForAgent - last writer wins timeout on shared .mcp.json (claude then copilot)", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed, { timeout: 30000 });

  const claude = installServerForAgent("example", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(claude.success);
  const afterClaude = readJsonConfig(join(tempDir, ".mcp.json"));
  const afterClaudeServer = (
    afterClaude.mcpServers as Record<string, Record<string, unknown>>
  ).example;
  assert.ok(afterClaudeServer);
  assert.strictEqual(afterClaudeServer.timeout, 30000);

  const copilot = installServerForAgent(
    "example",
    config,
    "github-copilot-cli",
    { local: true, cwd: tempDir },
  );
  assert.ok(copilot.success);
  const afterCopilot = readJsonConfig(join(tempDir, ".mcp.json"));
  const server = (
    afterCopilot.mcpServers as Record<string, Record<string, unknown>>
  ).example;
  assert.ok(server);
  assert.ok(!("timeout" in server));
});

test("installServerForAgent - last writer wins timeout on shared .mcp.json (copilot then claude)", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed, { timeout: 30000 });

  const copilot = installServerForAgent(
    "example",
    config,
    "github-copilot-cli",
    { local: true, cwd: tempDir },
  );
  assert.ok(copilot.success);
  const afterCopilot = readJsonConfig(join(tempDir, ".mcp.json"));
  const afterCopilotServer = (
    afterCopilot.mcpServers as Record<string, Record<string, unknown>>
  ).example;
  assert.ok(afterCopilotServer);
  assert.ok(!("timeout" in afterCopilotServer));

  const claude = installServerForAgent("example", config, "claude-code", {
    local: true,
    cwd: tempDir,
  });
  assert.ok(claude.success);
  const afterClaude = readJsonConfig(join(tempDir, ".mcp.json"));
  const afterClaudeServer = (
    afterClaude.mcpServers as Record<string, Record<string, unknown>>
  ).example;
  assert.ok(afterClaudeServer);
  assert.strictEqual(afterClaudeServer.timeout, 30000);
});

test("installServer - mixed claude-code and github-copilot-cli lift a bare .mcp.json", () => {
  const tempDir = createTempDir();
  writeFileSync(
    join(tempDir, ".mcp.json"),
    JSON.stringify({
      keep: { type: "http", url: "https://keep.example.com/mcp" },
    }),
  );

  const parsed = parseSource("https://mcp.example.com/mcp");
  const config = buildServerConfig(parsed);
  const results = installServer(
    "example",
    config,
    ["claude-code", "github-copilot-cli"],
    {
      routing: new Map<AgentType, "local" | "global">([
        ["claude-code", "local"],
        ["github-copilot-cli", "local"],
      ]),
      cwd: tempDir,
    },
  );

  assert.ok(results.get("claude-code")?.success);
  assert.ok(results.get("github-copilot-cli")?.success);
  const saved = readJsonConfig(join(tempDir, ".mcp.json"));
  assert.strictEqual(saved.keep, undefined);
  const servers = saved.mcpServers as Record<string, Record<string, unknown>>;
  const keep = servers.keep;
  const example = servers.example;
  assert.ok(keep);
  assert.ok(example);
  assert.strictEqual(keep.url, "https://keep.example.com/mcp");
});

test("installServer - github-copilot-cli global uses mcpServers key and CLI schema", () => {
  const tempDir = createTempDir();
  const originalPath = agents["github-copilot-cli"].configPath;
  agents["github-copilot-cli"].configPath = join(tempDir, "mcp-config.json");

  try {
    const parsed = parseSource("https://mcp.example.com/mcp");
    const config = buildServerConfig(parsed);

    const results = installServer("example", config, ["github-copilot-cli"], {
      routing: new Map<AgentType, "local" | "global">([
        ["github-copilot-cli", "global"],
      ]),
      cwd: tempDir,
    });

    const result = results.get("github-copilot-cli");
    assert.ok(result?.success);
    const saved = readJsonConfig(join(tempDir, "mcp-config.json"));
    const mcpServers = saved.mcpServers as Record<string, unknown>;
    const server = mcpServers.example as Record<string, unknown>;
    assert.strictEqual(server.type, "http");
    assert.strictEqual(server.url, "https://mcp.example.com/mcp");
    assert.deepStrictEqual(server.tools, ["*"]);
  } finally {
    agents["github-copilot-cli"].configPath = originalPath;
  }
});

test("installServer - github-copilot-cli global lifts a bare server map into mcpServers", () => {
  const tempDir = createTempDir();
  const originalPath = agents["github-copilot-cli"].configPath;
  const configPath = join(tempDir, "mcp-config.json");
  agents["github-copilot-cli"].configPath = configPath;
  writeFileSync(
    configPath,
    JSON.stringify({
      keep: { type: "http", url: "https://keep.example.com/mcp" },
    }),
  );

  try {
    const config = buildServerConfig(
      parseSource("https://mcp.example.com/mcp"),
    );
    const results = installServer("example", config, ["github-copilot-cli"], {
      routing: new Map<AgentType, "local" | "global">([
        ["github-copilot-cli", "global"],
      ]),
      cwd: tempDir,
    });

    assert.ok(results.get("github-copilot-cli")?.success);
    const saved = readJsonConfig(configPath);
    assert.strictEqual(saved.keep, undefined);
    const servers = saved.mcpServers as Record<string, Record<string, unknown>>;
    assert.strictEqual(servers.keep?.url, "https://keep.example.com/mcp");
    assert.strictEqual(servers.example?.url, "https://mcp.example.com/mcp");
  } finally {
    agents["github-copilot-cli"].configPath = originalPath;
  }
});

test("installServer - cline-cli global uses mcpServers key and Cline schema", () => {
  const tempDir = createTempDir();
  const originalPath = agents["cline-cli"].configPath;
  agents["cline-cli"].configPath = join(
    tempDir,
    "data",
    "settings",
    "cline_mcp_settings.json",
  );

  try {
    const parsed = parseSource("https://mcp.example.com/sse");
    const config = buildServerConfig(parsed, {
      transport: "sse",
      headers: {
        Authorization: "Bearer token",
      },
    });

    const results = installServer("example", config, ["cline-cli"], {
      routing: new Map<AgentType, "local" | "global">([
        ["cline-cli", "global"],
      ]),
      cwd: tempDir,
    });

    const result = results.get("cline-cli");
    assert.ok(result?.success);

    const saved = readJsonConfig(
      join(tempDir, "data", "settings", "cline_mcp_settings.json"),
    );
    const mcpServers = saved.mcpServers as Record<string, unknown>;
    const server = mcpServers.example as Record<string, unknown>;

    assert.strictEqual(server.url, "https://mcp.example.com/sse");
    assert.strictEqual(server.type, "sse");
    assert.strictEqual(server.disabled, false);
    assert.deepStrictEqual(server.headers, {
      Authorization: "Bearer token",
    });
  } finally {
    agents["cline-cli"].configPath = originalPath;
  }
});

test("installServer - cline extension global uses VS Code global storage path", () => {
  const tempDir = createTempDir();
  const originalPath = agents.cline.configPath;
  agents.cline.configPath = join(
    tempDir,
    "Code",
    "User",
    "globalStorage",
    "saoudrizwan.claude-dev",
    "settings",
    "cline_mcp_settings.json",
  );

  try {
    const parsed = parseSource("https://mcp.example.com/mcp");
    const config = buildServerConfig(parsed);

    const results = installServer("example", config, ["cline"], {
      routing: new Map<AgentType, "local" | "global">([["cline", "global"]]),
      cwd: tempDir,
    });

    const result = results.get("cline");
    assert.ok(result?.success);

    const saved = readJsonConfig(
      join(
        tempDir,
        "Code",
        "User",
        "globalStorage",
        "saoudrizwan.claude-dev",
        "settings",
        "cline_mcp_settings.json",
      ),
    );
    const mcpServers = saved.mcpServers as Record<string, unknown>;
    const server = mcpServers.example as Record<string, unknown>;

    assert.strictEqual(server.url, "https://mcp.example.com/mcp");
    assert.strictEqual(server.type, "streamableHttp");
    assert.strictEqual(server.disabled, false);
  } finally {
    agents.cline.configPath = originalPath;
  }
});

test("installServer - mcporter local writes config/mcporter.json", () => {
  const tempDir = createTempDir();
  const parsed = parseSource("mcp-server-postgres");
  const config = buildServerConfig(parsed);

  const results = installServer("postgres", config, ["mcporter"], {
    routing: new Map<AgentType, "local" | "global">([["mcporter", "local"]]),
    cwd: tempDir,
  });

  const result = results.get("mcporter");
  assert.ok(result?.success);
  assert.strictEqual(result?.path, join(tempDir, "config", "mcporter.json"));
  assert.strictEqual(
    existsSync(join(tempDir, "config", "mcporter.json")),
    true,
  );
});

test("installServer - mcporter global prefers existing mcporter.jsonc", () => {
  const tempDir = createTempDir();
  const originalPath = agents.mcporter.configPath;
  agents.mcporter.configPath = join(tempDir, ".mcporter", "mcporter.json");
  mkdirSync(join(tempDir, ".mcporter"), { recursive: true });
  writeFileSync(join(tempDir, ".mcporter", "mcporter.jsonc"), "{}");

  try {
    const parsed = parseSource("https://mcp.example.com/mcp");
    const config = buildServerConfig(parsed);
    const results = installServer("example", config, ["mcporter"], {
      routing: new Map<AgentType, "local" | "global">([["mcporter", "global"]]),
      cwd: tempDir,
    });

    const result = results.get("mcporter");
    assert.ok(result?.success);
    assert.strictEqual(
      result?.path,
      join(tempDir, ".mcporter", "mcporter.jsonc"),
    );
    assert.strictEqual(
      existsSync(join(tempDir, ".mcporter", "mcporter.jsonc")),
      true,
    );
  } finally {
    agents.mcporter.configPath = originalPath;
  }
});

test("installServer - mcporter global prefers mcporter.json over mcporter.jsonc", () => {
  const tempDir = createTempDir();
  const originalPath = agents.mcporter.configPath;
  agents.mcporter.configPath = join(tempDir, ".mcporter", "mcporter.json");
  mkdirSync(join(tempDir, ".mcporter"), { recursive: true });
  writeFileSync(join(tempDir, ".mcporter", "mcporter.json"), "{}");
  writeFileSync(join(tempDir, ".mcporter", "mcporter.jsonc"), "{}");

  try {
    const parsed = parseSource("https://mcp.example.com/mcp");
    const config = buildServerConfig(parsed);
    const results = installServer("example", config, ["mcporter"], {
      routing: new Map<AgentType, "local" | "global">([["mcporter", "global"]]),
      cwd: tempDir,
    });

    const result = results.get("mcporter");
    assert.ok(result?.success);
    assert.strictEqual(
      result?.path,
      join(tempDir, ".mcporter", "mcporter.json"),
    );
  } finally {
    agents.mcporter.configPath = originalPath;
  }
});

test("updateGitignoreWithPaths - creates .gitignore when missing", () => {
  const tempDir = createTempDir();
  const configPath = join(tempDir, ".cursor", "mcp.json");

  const result = updateGitignoreWithPaths([configPath], { cwd: tempDir });

  assert.deepStrictEqual(result.added, [".cursor/mcp.json"]);
  const gitignorePath = join(tempDir, ".gitignore");
  assert.strictEqual(existsSync(gitignorePath), true);
  assert.strictEqual(
    readFileSync(gitignorePath, "utf-8"),
    ".cursor/mcp.json\n",
  );
});

test("updateGitignoreWithPaths - appends only new local paths", () => {
  const tempDir = createTempDir();
  const gitignorePath = join(tempDir, ".gitignore");

  updateGitignoreWithPaths([join(tempDir, ".cursor", "mcp.json")], {
    cwd: tempDir,
  });
  const result = updateGitignoreWithPaths(
    [
      join(tempDir, ".cursor", "mcp.json"),
      join(tempDir, ".vscode", "mcp.json"),
      join(tempDir, "..", "outside.json"),
    ],
    { cwd: tempDir },
  );

  assert.deepStrictEqual(result.added, [".vscode/mcp.json"]);
  assert.strictEqual(
    readFileSync(gitignorePath, "utf-8"),
    ".cursor/mcp.json\n.vscode/mcp.json\n",
  );
});

// Cleanup and summary
cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
