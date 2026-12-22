#!/usr/bin/env tsx

import assert from "node:assert";
import {
  mkdtempSync,
  rmSync,
  readdirSync,
  readFileSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  statSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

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
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`✗ ${name}`);
    console.error(`  ${(err as Error).message}`);
    failed++;
  }
}

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "add-mcp-cli-test-"));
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

const testFileDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(testFileDir, "..", "..");
const indexPath = join(repoRoot, "src", "index.ts");
const tsxBin = join(repoRoot, "node_modules", ".bin", "tsx");

function runCli(
  args: string[],
  cwd: string,
  homeDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    CODEX_HOME: join(homeDir, ".codex"),
    NO_COLOR: "1",
    ...extraEnv,
  };
  // Drop host agent-home overrides unless a test sets them explicitly, so a
  // developer machine (or Junie itself via JUNIE_HOME) cannot leak into e2e.
  for (const key of [
    "CLINE_DIR",
    "COPILOT_HOME",
    "GROK_HOME",
    "HERMES_HOME",
    "JUNIE_HOME",
    "KIMI_CODE_HOME",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_HOME",
    "OPENCLAW_PROFILE",
    "OPENCLAW_STATE_DIR",
    "PI_CODING_AGENT_DIR",
  ] as const) {
    if (!(key in extraEnv)) {
      delete env[key];
    }
  }
  return spawnSync(tsxBin, [indexPath, ...args], {
    cwd,
    encoding: "utf-8",
    env,
  });
}

function claudeDesktopConfigPath(homeDir: string): string {
  if (process.platform === "darwin") {
    return join(
      homeDir,
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    );
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || join(homeDir, "AppData", "Roaming");
    return join(appData, "Claude", "claude_desktop_config.json");
  }
  return join(homeDir, ".config", "Claude", "claude_desktop_config.json");
}

function windsurfConfigPath(homeDir: string): string {
  return join(homeDir, ".codeium", "windsurf", "mcp_config.json");
}

function antigravityConfigPath(homeDir: string): string {
  return join(homeDir, ".gemini", "config", "mcp_config.json");
}

function seedFindRegistries(homeDir: string) {
  const configPath = join(homeDir, ".config", "add-mcp", "config.json");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        version: 1,
        findRegistries: [
          {
            url: "https://add-mcp.com/registry/api/v1/servers",
            label: "add-mcp registry",
          },
          {
            url: "https://registry.modelcontextprotocol.io/v0.1/servers",
            label: "Official Anthropic registry",
          },
        ],
      },
      null,
      2,
    ),
    "utf-8",
  );
}

// Regression: https://github.com/neon-solutions/add-mcp/issues/29
test("E2E CLI: absolute path with spaces is preserved as single command", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const binaryPath =
    "/Applications/Hopper Disassembler.app/Contents/MacOS/HopperMCPServer";

  const result = runCli(
    [binaryPath, "-a", "cursor", "-y", "--name", "Hopper"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const server = servers.Hopper as Record<string, unknown>;

  assert.ok(server, "Hopper server should be configured");
  assert.strictEqual(
    server.command,
    binaryPath,
    "command must keep the full path verbatim (including spaces)",
  );
  assert.deepStrictEqual(
    server.args,
    [],
    "no implicit arg-splitting on spaces in the path",
  );
});

test("E2E CLI: absolute path with spaces accepts repeated --args", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const binaryPath = "/opt/Some App/bin/my-server";

  const result = runCli(
    [
      binaryPath,
      "-a",
      "cursor",
      "-y",
      "--name",
      "Server",
      "--args",
      "--port",
      "--args",
      "3000",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".cursor", "mcp.json");
  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const server = servers.Server as Record<string, unknown>;

  assert.strictEqual(server.command, binaryPath);
  assert.deepStrictEqual(server.args, ["--port", "3000"]);
});

test("E2E CLI: refuses a server name that shadows Object.prototype", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "cursor",
      "-y",
      "--name",
      "constructor",
    ],
    projectDir,
    homeDir,
  );

  assert.strictEqual(result.status, 1);
  assert.match(
    result.stdout + result.stderr,
    /"constructor" cannot be used as a server name/,
  );
  assert.strictEqual(
    existsSync(join(projectDir, ".cursor", "mcp.json")),
    false,
  );
});

test("E2E CLI: --gitignore adds local config path", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "cursor", "-y", "--gitignore"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const gitignorePath = join(projectDir, ".gitignore");
  assert.strictEqual(existsSync(gitignorePath), true);
  assert.strictEqual(
    readFileSync(gitignorePath, "utf-8"),
    ".cursor/mcp.json\n",
  );
});

test("E2E CLI: --gitignore with --global warns and does not write project .gitignore", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "cursor", "-g", "-y", "--gitignore"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const combinedOutput = `${result.stdout}\n${result.stderr}`;
  assert.match(
    combinedOutput,
    /--gitignore is only supported for project-scoped installations; ignoring\./,
  );
  assert.strictEqual(existsSync(join(projectDir, ".gitignore")), false);
  assert.strictEqual(existsSync(join(homeDir, ".cursor", "mcp.json")), true);
});

test("E2E CLI: -y keeps project-capable agents project-scoped by default", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-y",
      "--name",
      "project-scope",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(existsSync(join(projectDir, ".cursor", "mcp.json")), true);
  assert.strictEqual(existsSync(join(homeDir, ".cursor", "mcp.json")), false);
});

test("E2E CLI: global-only selections force a shared global scope", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-a",
      "claude-desktop",
      "-y",
      "--name",
      "shared-global-scope",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(
    existsSync(join(projectDir, ".cursor", "mcp.json")),
    false,
  );
  assert.strictEqual(existsSync(join(homeDir, ".cursor", "mcp.json")), true);
  assert.strictEqual(existsSync(claudeDesktopConfigPath(homeDir)), true);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Selected agents require global installation/);
  assert.match(output, /Scope:\s*Global/);
});

test("E2E CLI: find -y seeds the default registry and installs", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["find", "neon", "-a", "cursor", "-y"],
    projectDir,
    homeDir,
  );
  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Using add-mcp registry/);

  const addMcpConfigPath = join(homeDir, ".config", "add-mcp", "config.json");
  const addMcpConfig = JSON.parse(readFileSync(addMcpConfigPath, "utf-8")) as {
    findRegistries?: Array<{ url: string; label?: string }>;
  };
  assert.deepStrictEqual(addMcpConfig.findRegistries, [
    {
      url: "https://add-mcp.com/registry/api/v1/servers",
      label: "add-mcp registry",
    },
  ]);

  const cursorConfigPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(cursorConfigPath), true);
  const cursorConfig = JSON.parse(readFileSync(cursorConfigPath, "utf-8")) as {
    mcpServers?: Record<string, { url?: string }>;
  };
  const neonConfig = Object.values(cursorConfig.mcpServers ?? {}).find(
    (server) => server.url === "https://mcp.neon.tech/mcp",
  );
  assert.ok(
    neonConfig,
    "Neon remote should be installed from default registry",
  );
});

test("E2E CLI: find -y picks best match and installs remote", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  seedFindRegistries(homeDir);

  const result = runCli(
    ["find", "postman", "-a", "cursor", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const savedConfig = JSON.parse(readFileSync(configPath, "utf-8")) as {
    mcpServers?: Record<string, { url?: string }>;
  };
  const postmanConfig = Object.values(savedConfig.mcpServers ?? {}).find(
    (server) => server.url === "https://mcp.postman.com/minimal",
  );
  assert.ok(postmanConfig);
  assert.strictEqual(postmanConfig?.url, "https://mcp.postman.com/minimal");
});

test("E2E CLI: search alias defaults to HTTP endpoint when both are available", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  seedFindRegistries(homeDir);

  const result = runCli(
    ["search", "linear", "-a", "cursor", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const savedConfig = JSON.parse(readFileSync(configPath, "utf-8")) as {
    mcpServers?: Record<string, { url?: string; type?: string }>;
  };
  const selected = Object.values(savedConfig.mcpServers ?? {}).find(
    (server) => server.url?.includes("linear.app") === true,
  );
  assert.ok(selected, "expected search alias to install a linear endpoint");
  assert.strictEqual(
    selected?.url,
    "https://mcp.linear.app/mcp",
    "expected search alias to prefer HTTP endpoint by default",
  );
});

test("E2E CLI: mcporter default install writes project config", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "mcporter", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(
    existsSync(join(projectDir, "config", "mcporter.json")),
    true,
  );
});

test("E2E CLI: mcporter global install writes home config", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "mcporter", "-g", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(
    existsSync(join(homeDir, ".mcporter", "mcporter.json")),
    true,
  );
});

test("E2E CLI: Goose HTTP install with headers", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "goose",
      "-y",
      "--name",
      "example",
      "--header",
      "Authorization: Bearer token",
      "--header",
      "x-read-only: true",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const gooseConfigPath = join(homeDir, ".config", "goose", "config.yaml");
  assert.strictEqual(existsSync(gooseConfigPath), true);

  const saved = yaml.load(readFileSync(gooseConfigPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const extensions = saved.extensions as Record<string, unknown>;
  const server = extensions.example as Record<string, unknown>;

  assert.strictEqual(server.type, "streamable_http");
  assert.strictEqual(server.uri, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.headers, {
    Authorization: "Bearer token",
    "x-read-only": "true",
  });
});

test("E2E CLI: fx remote install writes ~/.fx/mcp.json without -g", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-y",
      "--name",
      "example",
      "--header",
      "X-Workspace: demo",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".fx", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(statSync(join(homeDir, ".fx")).mode & 0o777, 0o700);
  assert.strictEqual(statSync(configPath).mode & 0o777, 0o600);
  assert.strictEqual(existsSync(join(projectDir, ".fx.json")), false);
  assert.strictEqual(existsSync(join(projectDir, "mcp.json")), false);

  const saved = JSON.parse(readFileSync(configPath, "utf-8")) as {
    mcp: Record<string, Record<string, unknown>>;
  };
  const server = saved.mcp.example;
  assert.ok(server);
  assert.strictEqual(server.type, "http");
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.strictEqual(server.enabled, true);
  assert.deepStrictEqual(server.headers, {
    "X-Workspace": "demo",
  });
});

test("E2E CLI: fx writes bearer_token_env", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-y",
      "--name",
      "example",
      "--bearer-token-env",
      "NEON_API_KEY",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(homeDir, ".fx", "mcp.json"), "utf-8"),
  ) as { mcp: Record<string, Record<string, unknown>> };
  const server = saved.mcp.example;
  assert.ok(server);
  assert.strictEqual(server.bearer_token_env, "NEON_API_KEY");
  assert.strictEqual("headers" in server, false);
});

test("E2E CLI: mixed fx then cursor keeps Authorization on Cursor and bearer_token_env on fx", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-a",
      "cursor",
      "-y",
      "--name",
      "example",
      "--header",
      "Authorization: Bearer token",
      "--bearer-token-env",
      "NEON_API_KEY",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /bearer token env var is not supported by Cursor/);
  assert.match(
    output,
    /Authorization header dropped from the fx config; fx reads the token from NEON_API_KEY/,
  );

  const fxSaved = JSON.parse(
    readFileSync(join(homeDir, ".fx", "mcp.json"), "utf-8"),
  ) as { mcp: Record<string, Record<string, unknown>> };
  const fxServer = fxSaved.mcp.example;
  assert.ok(fxServer);
  assert.strictEqual(fxServer.bearer_token_env, "NEON_API_KEY");
  assert.strictEqual("headers" in fxServer, false);

  const cursorSaved = JSON.parse(
    readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf-8"),
  ) as { mcpServers: Record<string, Record<string, unknown>> };
  const cursorServer = cursorSaved.mcpServers.example;
  assert.ok(cursorServer);
  assert.deepStrictEqual(cursorServer.headers, {
    Authorization: "Bearer token",
  });
});

test("E2E CLI: --bearer-token-env rejects a value in place of a name", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-y",
      "--header",
      "Authorization: Bearer token",
      "--bearer-token-env",
      "Bearer sk-live",
    ],
    projectDir,
    homeDir,
  );

  const output = `${result.stdout}\n${result.stderr}`;
  assert.notStrictEqual(result.status, 0);
  assert.match(output, /not a valid name/);
  assert.strictEqual(existsSync(join(homeDir, ".fx")), false);
});

test("E2E CLI: whitespace-only --bearer-token-env fails", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-y",
      "--bearer-token-env",
      "   ",
    ],
    projectDir,
    homeDir,
  );

  const output = `${result.stdout}\n${result.stderr}`;
  assert.notStrictEqual(result.status, 0);
  assert.match(output, /Invalid --bearer-token-env/);
  assert.strictEqual(existsSync(join(homeDir, ".fx")), false);
});

test("E2E CLI: --bearer-token-env is ignored for stdio installs", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "mcp-server-postgres",
      "-a",
      "fx",
      "-y",
      "--name",
      "postgres",
      "--bearer-token-env",
      "NEON_API_KEY",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /--bearer-token-env is only used for remote URLs/);

  const saved = JSON.parse(
    readFileSync(join(homeDir, ".fx", "mcp.json"), "utf-8"),
  ) as { mcp: Record<string, Record<string, unknown>> };
  const server = saved.mcp.postgres;
  assert.ok(server);
  assert.strictEqual(server.type, "local");
  assert.strictEqual("bearer_token_env" in server, false);
});

test("E2E CLI: fx rejects a literal Authorization header", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "fx",
      "-y",
      "--name",
      "example",
      "--header",
      "Authorization: Bearer token",
    ],
    projectDir,
    homeDir,
  );

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /literal Authorization header/);
  assert.match(output, /--bearer-token-env/);
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(existsSync(join(homeDir, ".fx")), false);
});

test("E2E CLI: fx stdio install uses command array and environment", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "mcp-server-postgres",
      "-a",
      "fx",
      "-y",
      "--name",
      "postgres",
      "--env",
      "DATABASE_URL=postgres://localhost/test",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(homeDir, ".fx", "mcp.json"), "utf-8"),
  ) as { mcp: Record<string, Record<string, unknown>> };
  const server = saved.mcp.postgres;
  assert.ok(server);
  assert.strictEqual(server.type, "local");
  assert.deepStrictEqual(server.command, ["npx", "-y", "mcp-server-postgres"]);
  assert.deepStrictEqual(server.environment, {
    DATABASE_URL: "postgres://localhost/test",
  });
  assert.strictEqual("args" in server, false);
});

test("E2E CLI: fx list reads the command-array identity", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const install = runCli(
    ["mcp-server-github", "-a", "fx", "-y", "--name", "github"],
    projectDir,
    homeDir,
  );
  if (install.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`,
    );
  }

  const listed = runCli(["list", "-g", "-a", "fx"], projectDir, homeDir);
  if (listed.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${listed.stdout}\nSTDERR:\n${listed.stderr}`,
    );
  }

  const output = `${listed.stdout}\n${listed.stderr}`;
  assert.match(output, /github/);
  assert.match(output, /mcp-server-github/);
});

test("E2E CLI: Goose HTTP install with -h header shorthand", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "goose",
      "-y",
      "--name",
      "example",
      "-h",
      "Authorization: Bearer token",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const gooseConfigPath = join(homeDir, ".config", "goose", "config.yaml");
  const saved = yaml.load(readFileSync(gooseConfigPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const extensions = saved.extensions as Record<string, unknown>;
  const server = extensions.example as Record<string, unknown>;

  assert.deepStrictEqual(server.headers, {
    Authorization: "Bearer token",
  });
});

test("E2E CLI: remote server to claude-desktop errors with custom message", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "claude-desktop", "-y"],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(
    output,
    /don't support http transport/,
    "should report unsupported transport",
  );
  assert.match(
    output,
    /Settings.*Connectors/,
    "should include the custom unsupportedTransportMessage",
  );
});

test("E2E CLI: --all skips claude-desktop for remote server with custom message", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "--all", "-y"],
    projectDir,
    homeDir,
  );

  assert.strictEqual(result.status, 0, "CLI should succeed");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(
    output,
    /Skipping agents.*Claude Desktop/,
    "should warn about skipping Claude Desktop",
  );
  assert.match(
    output,
    /Settings.*Connectors/,
    "should include the custom unsupportedTransportMessage",
  );
});

test("E2E CLI: stdio server to claude-desktop succeeds", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "claude-desktop",
      "-y",
      "--name",
      "filesystem",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = claudeDesktopConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  assert.ok(servers.filesystem, "filesystem server should be configured");

  const server = servers.filesystem as Record<string, unknown>;
  assert.strictEqual(server.command, "npx");
});

test("E2E CLI: global -y with no detected agents skips claude-desktop for a remote server", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-g", "-y", "--name", "example"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /none detected/);
  assert.match(output, /Skipping agents.*Claude Desktop/);
  assert.strictEqual(existsSync(claudeDesktopConfigPath(homeDir)), false);

  const cursor = JSON.parse(
    readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(
    cursor.mcpServers.example.url,
    "https://mcp.example.com/mcp",
  );
});

test("E2E CLI: global -y skips detected claude-desktop for a remote server", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  mkdirSync(dirname(claudeDesktopConfigPath(homeDir)), { recursive: true });

  const result = runCli(
    ["https://mcp.example.com/mcp", "-g", "-y", "--name", "example"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Skipping agents.*Claude Desktop/);
  assert.strictEqual(existsSync(claudeDesktopConfigPath(homeDir)), false);

  const cursor = JSON.parse(
    readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(
    cursor.mcpServers.example.url,
    "https://mcp.example.com/mcp",
  );
});

test("E2E CLI: remote server to antigravity succeeds with serverUrl config", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "antigravity",
      "-y",
      "--name",
      "remote",
      "--header",
      "Authorization: Bearer token",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = antigravityConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const server = servers.remote as Record<string, unknown>;
  assert.strictEqual(server.serverUrl, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.headers, {
    Authorization: "Bearer token",
  });
});

test("E2E CLI: --all includes antigravity for remote server", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "--all", "-y"],
    projectDir,
    homeDir,
  );

  assert.strictEqual(result.status, 0, "CLI should succeed");

  const configPath = antigravityConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const antigravityRemoteServer = Object.values(servers).find((value) => {
    const server = value as Record<string, unknown>;
    return server.serverUrl === "https://mcp.example.com/mcp";
  });
  assert.ok(
    antigravityRemoteServer,
    "remote antigravity server should exist in mcpServers",
  );
});

test("E2E CLI: stdio server to antigravity succeeds", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "antigravity",
      "-y",
      "--name",
      "filesystem",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = antigravityConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  assert.ok(servers.filesystem, "filesystem server should be configured");

  const server = servers.filesystem as Record<string, unknown>;
  assert.strictEqual(server.command, "npx");
});

test("E2E CLI: remote server to windsurf succeeds with serverUrl config", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "windsurf",
      "-y",
      "--name",
      "remote",
      "--header",
      "Authorization: Bearer token",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = windsurfConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const server = servers.remote as Record<string, unknown>;
  assert.strictEqual(server.serverUrl, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.headers, {
    Authorization: "Bearer token",
  });
});

test("E2E CLI: --all includes windsurf for remote server", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "--all", "-y"],
    projectDir,
    homeDir,
  );

  assert.strictEqual(result.status, 0, "CLI should succeed");

  const configPath = windsurfConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const windsurfRemoteServer = Object.values(servers).find((value) => {
    const server = value as Record<string, unknown>;
    return server.serverUrl === "https://mcp.example.com/mcp";
  });
  assert.ok(
    windsurfRemoteServer,
    "remote windsurf server should exist in mcpServers",
  );
});

test("E2E CLI: stdio server to windsurf succeeds", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "windsurf",
      "-y",
      "--name",
      "filesystem",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = windsurfConfigPath(homeDir);
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  assert.ok(servers.filesystem, "filesystem server should be configured");

  const server = servers.filesystem as Record<string, unknown>;
  assert.strictEqual(server.command, "npx");
});

test("E2E CLI: windsurf aliases (codeium, cascade) install to windsurf config", () => {
  for (const alias of ["codeium", "cascade"] as const) {
    const projectDir = createTempDir();
    const homeDir = createTempDir();

    const result = runCli(
      ["https://mcp.example.com/mcp", "-a", alias, "-y", "--name", "remote"],
      projectDir,
      homeDir,
    );

    assert.strictEqual(result.status, 0, `${alias} alias should succeed`);

    const configPath = windsurfConfigPath(homeDir);
    assert.strictEqual(existsSync(configPath), true);

    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    const servers = saved.mcpServers as Record<string, unknown>;
    assert.ok(servers.remote, `${alias} should write remote server config`);
  }
});

test("E2E CLI: local stdio install supports repeated --env", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-y",
      "--name",
      "filesystem",
      "--env",
      "API_KEY=secret",
      "--env",
      "NESTED=value=with=equals",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const servers = saved.mcpServers as Record<string, unknown>;
  const server = servers.filesystem as Record<string, unknown>;

  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.env, {
    API_KEY: "secret",
    NESTED: "value=with=equals",
  });
});

test("E2E CLI: invalid --env format exits with error", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-y",
      "--env",
      "INVALID_ENV",
    ],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid --env value\(s\)/);
  assert.match(output, /Use 'KEY=VALUE' format\./);
});

test("E2E CLI: --header with empty value hints at shell expansion", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-y", "--header", "Authorization: "],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid --header value\(s\)/);
  assert.match(output, /single quotes/);
  assert.match(output, /\$\{VAR\}/);
});

test("E2E CLI: --env with empty value hints at shell expansion", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-y",
      "--env",
      "API_KEY=",
    ],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid --env value\(s\)/);
  assert.match(output, /single quotes/);
  assert.match(output, /\$\{VAR\}/);
});

test("E2E CLI: --env with no equals does not show shell-expansion hint", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "@modelcontextprotocol/server-filesystem",
      "-a",
      "cursor",
      "-y",
      "--env",
      "no-equals-here",
    ],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid --env value\(s\)/);
  assert.doesNotMatch(output, /single quotes/);
});

test("E2E CLI: --header with no colon does not show shell-expansion hint", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-y", "--header", "no-colon-here"],
    projectDir,
    homeDir,
  );

  assert.notStrictEqual(result.status, 0, "CLI should exit with non-zero");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid --header value\(s\)/);
  assert.doesNotMatch(output, /single quotes/);
});

test("E2E CLI: remote install with --env warns and succeeds", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "cursor",
      "-y",
      "--env",
      "API_KEY=secret",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(
    output,
    /--env is only used for local\/package\/command installs, ignoring/,
  );

  const configPath = join(projectDir, ".cursor", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
});
// ── list command tests ───────────────────────────────────────────────────

test("list: shows servers for detected agents in project", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Seed Cursor config with servers
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
        github: { command: "npx", args: ["-y", "mcp-server-github"] },
      },
    }),
  );

  // Seed Claude Code config
  writeFileSync(
    join(projectDir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        context7: { url: "https://mcp.context7.com/mcp" },
      },
    }),
  );

  const result = runCli(["list"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Cursor/);
  assert.match(output, /neon/);
  assert.match(output, /github/);
  assert.match(output, /Claude Code/);
  assert.match(output, /context7/);
});

test("list: shows Gemini CLI httpUrl and honors its precedence", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const geminiDir = join(projectDir, ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(
    join(geminiDir, "settings.json"),
    JSON.stringify({
      mcpServers: {
        context7: {
          httpUrl: "https://mcp.context7.com/mcp",
          headers: { CONTEXT7_API_KEY: "test" },
        },
        migrating: {
          httpUrl: "https://legacy.example.com/mcp",
          url: "https://new.example.com/mcp",
          type: "http",
        },
      },
    }),
  );

  const result = runCli(["list", "-a", "gemini-cli"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /context7.*https:\/\/mcp\.context7\.com\/mcp/);
  assert.match(output, /migrating.*https:\/\/legacy\.example\.com\/mcp/);
  assert.doesNotMatch(output, /https:\/\/new\.example\.com\/mcp/);
});

test("list: shows 'no servers configured' when agent detected but empty", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Create .cursor dir but with empty mcpServers
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
  );

  const result = runCli(["list"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Cursor/);
  assert.match(output, /no servers configured/);
});

test("list: empty .mcp.json does not abort listing VS Code servers", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeFileSync(join(projectDir, ".mcp.json"), "");
  mkdirSync(join(projectDir, ".vscode"), { recursive: true });
  writeFileSync(
    join(projectDir, ".vscode", "mcp.json"),
    JSON.stringify({
      servers: { keep: { url: "https://keep.example.com/mcp" } },
    }),
  );

  const result = runCli(["list"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /VS Code/);
  assert.match(output, /keep/);
});

test("list: comment-only .mcp.json does not abort listing VS Code servers", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeFileSync(join(projectDir, ".mcp.json"), "// MCP configuration\n");
  mkdirSync(join(projectDir, ".vscode"), { recursive: true });
  writeFileSync(
    join(projectDir, ".vscode", "mcp.json"),
    JSON.stringify({
      servers: { keep: { url: "https://keep.example.com/mcp" } },
    }),
  );

  const result = runCli(["list"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /VS Code/);
  assert.match(output, /keep/);
});

test("list: a malformed Copilot .mcp.json does not abort listing VS Code servers", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeFileSync(
    join(projectDir, ".mcp.json"),
    `{
  "mcpServers": {
    "keep": { "url": "https://copilot.example.com/mcp" },
  }
}
`,
  );
  mkdirSync(join(projectDir, ".vscode"), { recursive: true });
  writeFileSync(
    join(projectDir, ".vscode", "mcp.json"),
    JSON.stringify({
      servers: { vscode: { url: "https://vscode.example.com/mcp" } },
    }),
  );

  const result = runCli(["list"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /VS Code/);
  assert.match(output, /vscode/);
  assert.match(output, /GitHub Copilot CLI/);
  assert.match(output, /Invalid JSON/);
});

test("remove: unreadable Copilot config is an error, not a missing server", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".github"), { recursive: true });
  writeFileSync(
    join(projectDir, ".github", "mcp.json"),
    `{
  "mcpServers": {
    "keep": { "url": "https://keep.example.com/mcp" },
  }
}
`,
  );

  const result = runCli(
    ["remove", "keep", "-a", "github-copilot-cli", "-y"],
    projectDir,
    homeDir,
  );
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid JSON/);
  assert.doesNotMatch(output, /No matching servers found/);
  assert.match(
    readFileSync(join(projectDir, ".github", "mcp.json"), "utf-8"),
    /keep/,
  );
});

test("remove: does not mutate a shared .mcp.json that Copilot could not read", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  const malformed = `{
  "mcpServers": {
    "keep": { "url": "https://keep.example.com/mcp" },
  }
}
`;
  writeFileSync(join(projectDir, ".mcp.json"), malformed);
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        keep: { url: "https://keep.example.com/mcp" },
        added: { url: "https://added.example.com/mcp" },
      },
    }),
  );

  const result = runCli(["remove", "keep", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, ".mcp.json"), "utf-8"),
    malformed,
  );
  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(cursor.mcpServers.keep, undefined);
  assert.ok(cursor.mcpServers.added);
});

test("list: shows 'not detected' when -a targets absent agent", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const result = runCli(["list", "-a", "cursor"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Cursor/);
  assert.match(output, /not detected/);
});

test("list: shows help when no agents detected", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const result = runCli(["list"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /No agents detected/);
});

// ── remove command tests ─────────────────────────────────────────────────

test("remove: removes server by name with -y", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  const configPath = join(cursorDir, "mcp.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
        github: { command: "npx", args: ["-y", "mcp-server-github"] },
      },
    }),
  );

  const result = runCli(["remove", "neon", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.strictEqual(config.mcpServers.neon, undefined);
  assert.ok(config.mcpServers.github);
});

test("remove: matches by URL identity with -y", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  const configPath = join(cursorDir, "mcp.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        "my-neon": { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  const result = runCli(
    ["remove", "https://mcp.neon.tech/mcp", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.strictEqual(config.mcpServers["my-neon"], undefined);
});

test("remove: matches Gemini CLI httpUrl identity with -y", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const geminiDir = join(projectDir, ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  const configPath = join(geminiDir, "settings.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        context7: {
          httpUrl: "https://mcp.context7.com/mcp",
        },
      },
    }),
  );

  const result = runCli(
    ["remove", "https://mcp.context7.com/mcp", "-y"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const config = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.strictEqual(config.mcpServers.context7, undefined);
});

test("remove: prints message when no matches found", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );

  const result = runCli(["remove", "nonexistent", "-y"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /No matching servers found/);
});

// ── sync command tests ───────────────────────────────────────────────────

test("sync: command-array fx args match Cursor args on global sync", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(homeDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        postgres: {
          command: "npx",
          args: ["-y", "mcp-server-postgres"],
        },
      },
    }),
  );

  mkdirSync(join(homeDir, ".fx"), { recursive: true });
  writeFileSync(
    join(homeDir, ".fx", "mcp.json"),
    JSON.stringify({
      mcp: {
        pg: {
          type: "local",
          command: ["npx", "-y", "mcp-server-postgres"],
          enabled: true,
        },
      },
    }),
  );

  const result = runCli(["sync", "-g", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const output = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(output, /args differ/);

  const cursorConfig = JSON.parse(
    readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf-8"),
  );
  const fxConfig = JSON.parse(
    readFileSync(join(homeDir, ".fx", "mcp.json"), "utf-8"),
  );
  assert.ok(cursorConfig.mcpServers.pg, "Cursor should rename to pg");
  assert.strictEqual(cursorConfig.mcpServers.postgres, undefined);
  assert.ok(fxConfig.mcp.pg, "fx should keep pg");
});

test("sync: global sync skips remote servers for stdio-only Claude Desktop", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(homeDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );
  const desktopPath = claudeDesktopConfigPath(homeDir);
  mkdirSync(dirname(desktopPath), { recursive: true });
  const desktopOriginal = JSON.stringify({
    mcpServers: { pg: { command: "npx", args: ["-y", "mcp-server-postgres"] } },
  });
  writeFileSync(desktopPath, desktopOriginal);

  const result = runCli(["sync", "-g", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Skipped \(unsupported transport\)/);
  assert.match(output, /Claude Desktop: neon \(.*\) uses http/);
  assert.doesNotMatch(output, /Failed to/);

  assert.strictEqual(readFileSync(desktopPath, "utf-8"), desktopOriginal);
  const cursor = JSON.parse(
    readFileSync(join(homeDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.deepStrictEqual(Object.keys(cursor.mcpServers).sort(), ["neon", "pg"]);
  assert.strictEqual(cursor.mcpServers.pg.command, "npx");
});

test("sync: does not rename a remote entry in Claude Desktop's config", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(homeDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );
  const desktopPath = claudeDesktopConfigPath(homeDir);
  mkdirSync(dirname(desktopPath), { recursive: true });
  const desktopOriginal = JSON.stringify({
    mcpServers: { "neon-remote": { url: "https://mcp.neon.tech/mcp" } },
  });
  writeFileSync(desktopPath, desktopOriginal);

  const result = runCli(["sync", "-g", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Claude Desktop: neon \(.*\) uses http/);
  assert.doesNotMatch(output, /Failed to/);
  assert.strictEqual(readFileSync(desktopPath, "utf-8"), desktopOriginal);
});

test("sync: only unsupported-transport targets leaves configs unchanged", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(homeDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(homeDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );
  const desktopPath = claudeDesktopConfigPath(homeDir);
  mkdirSync(dirname(desktopPath), { recursive: true });
  writeFileSync(desktopPath, JSON.stringify({ mcpServers: {} }));

  const result = runCli(["sync", "-g"], projectDir, homeDir);

  assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Skipped \(unsupported transport\)/);
  assert.match(output, /already in sync \(some skipped\)/);
  assert.doesNotMatch(output, /Proceed with sync/);
  assert.deepStrictEqual(JSON.parse(readFileSync(desktopPath, "utf-8")), {
    mcpServers: {},
  });
});

test("sync: renames servers to canonical name across agents with -y", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Cursor: "neon" -> URL
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  const cursorConfigPath = join(cursorDir, "mcp.json");
  writeFileSync(
    cursorConfigPath,
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  // Claude Code: "neon-mcp" -> same URL
  const claudeConfigPath = join(projectDir, ".mcp.json");
  writeFileSync(
    claudeConfigPath,
    JSON.stringify({
      mcpServers: {
        "neon-mcp": { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  // "neon" is shorter than "neon-mcp", so canonical name should be "neon"
  const cursorConfig = JSON.parse(readFileSync(cursorConfigPath, "utf-8"));
  assert.ok(cursorConfig.mcpServers.neon, "Cursor should keep 'neon'");

  const claudeConfig = JSON.parse(readFileSync(claudeConfigPath, "utf-8"));
  assert.ok(
    claudeConfig.mcpServers.neon,
    "Claude Code should have 'neon' after sync",
  );
  assert.strictEqual(
    claudeConfig.mcpServers.neon.type,
    "http",
    "Claude Code entry should include type: http",
  );
  assert.strictEqual(
    claudeConfig.mcpServers.neon.url,
    "https://mcp.neon.tech/mcp",
    "Claude Code entry should include the URL",
  );
  assert.strictEqual(
    claudeConfig.mcpServers["neon-mcp"],
    undefined,
    "Claude Code should no longer have 'neon-mcp'",
  );
});

test("sync: does not rename an OpenCode server to an Object.prototype name", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { valueOf: { url: "https://x.example.com/mcp" } },
    }),
  );
  const opencodePath = join(projectDir, "opencode.json");
  const opencode = JSON.stringify({
    mcp: {
      "long-server-name": {
        type: "remote",
        url: "https://x.example.com/mcp",
        enabled: true,
      },
    },
  });
  writeFileSync(opencodePath, opencode);

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 1, result.stdout);
  assert.match(
    result.stdout + result.stderr,
    /"valueOf" cannot be used as a server name/,
  );
  assert.strictEqual(readFileSync(opencodePath, "utf-8"), opencode);
});

test("sync: wrapping a Copilot bare map removes the old alias", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  writeFileSync(
    join(projectDir, ".mcp.json"),
    JSON.stringify({
      z: { url: "https://example.invalid/mcp" },
    }),
  );
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        a: { url: "https://example.invalid/mcp" },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const written = JSON.parse(
    readFileSync(join(projectDir, ".mcp.json"), "utf-8"),
  ) as Record<string, unknown>;
  assert.strictEqual(written.z, undefined);
  const servers = written.mcpServers as Record<string, unknown>;
  assert.ok(servers.a);
  assert.strictEqual(servers.z, undefined);
});

test("sync: does not create .mcp.json that hides .github/mcp.json", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(projectDir, ".github"), { recursive: true });
  writeFileSync(
    join(projectDir, ".github", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        keep: {
          type: "http",
          url: "https://keep.example.invalid/mcp",
          headers: { "X-Tenant": "copilot" },
        },
      },
    }),
  );
  mkdirSync(join(projectDir, ".claude"), { recursive: true });
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        keep: {
          type: "http",
          url: "https://keep.example.invalid/mcp",
          headers: { "X-Tenant": "cursor" },
        },
        added: { type: "http", url: "https://new.example.invalid/mcp" },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Blocked/);
  assert.match(output, /Merge the servers/);

  assert.strictEqual(existsSync(join(projectDir, ".mcp.json")), false);
  const github = JSON.parse(
    readFileSync(join(projectDir, ".github", "mcp.json"), "utf-8"),
  );
  assert.ok(github.mcpServers.keep);

  const listed = runCli(
    ["list", "-a", "github-copilot-cli"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const listedOutput = `${listed.stdout}\n${listed.stderr}`;
  assert.match(listedOutput, /keep/);
  assert.doesNotMatch(listedOutput, /added/);
});

test("sync: unreadable Copilot config is not treated as empty", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(projectDir, ".github"), { recursive: true });
  writeFileSync(
    join(projectDir, ".github", "mcp.json"),
    `{
  "mcpServers": {
    "keep": { "url": "https://keep.example.invalid/mcp" },
  }
}
`,
  );
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
  );

  const empty = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(empty.status, 0, `${empty.stdout}\n${empty.stderr}`);
  const emptyOutput = `${empty.stdout}\n${empty.stderr}`;
  assert.match(emptyOutput, /Invalid JSON/);
  assert.doesNotMatch(emptyOutput, /already in sync/);

  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        added: { type: "http", url: "https://new.example.invalid/mcp" },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /Invalid JSON/);
  assert.doesNotMatch(output, /Failed to add/);
  assert.match(
    readFileSync(join(projectDir, ".github", "mcp.json"), "utf-8"),
    /keep/,
  );
  assert.doesNotMatch(
    readFileSync(join(projectDir, ".github", "mcp.json"), "utf-8"),
    /added/,
  );
});

test("sync: does not mutate a shared .mcp.json that Copilot could not read", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  const malformed = `{
  "mcpServers": {
    "keep": { "url": "https://keep.example.invalid/mcp" },
  }
}
`;
  writeFileSync(join(projectDir, ".mcp.json"), malformed);
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        keep: { type: "http", url: "https://keep.example.invalid/mcp" },
      },
    }),
  );
  mkdirSync(join(projectDir, ".vscode"), { recursive: true });
  writeFileSync(
    join(projectDir, ".vscode", "mcp.json"),
    JSON.stringify({ servers: {} }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, ".mcp.json"), "utf-8"),
    malformed,
  );
  const vscode = JSON.parse(
    readFileSync(join(projectDir, ".vscode", "mcp.json"), "utf-8"),
  );
  assert.ok(vscode.servers.keep);
});

test("sync: reconstructs required fields when syncing Cursor -> Claude Code", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Cursor stores remote servers without 'type' (its transform strips it)
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        vercel: { url: "https://vercel.com/mcp" },
        neon: { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  // Claude Code has no servers yet, but .mcp.json exists
  const claudeConfigPath = join(projectDir, ".mcp.json");
  writeFileSync(claudeConfigPath, JSON.stringify({ mcpServers: {} }));

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const claudeConfig = JSON.parse(readFileSync(claudeConfigPath, "utf-8"));

  // Both servers should be synced to Claude Code with type: "http"
  assert.ok(claudeConfig.mcpServers.vercel, "Claude Code should have 'vercel'");
  assert.strictEqual(
    claudeConfig.mcpServers.vercel.type,
    "http",
    "vercel should have type: http even though Cursor didn't store it",
  );
  assert.strictEqual(
    claudeConfig.mcpServers.vercel.url,
    "https://vercel.com/mcp",
  );

  assert.ok(claudeConfig.mcpServers.neon, "Claude Code should have 'neon'");
  assert.strictEqual(
    claudeConfig.mcpServers.neon.type,
    "http",
    "neon should have type: http even though Cursor didn't store it",
  );
  assert.strictEqual(
    claudeConfig.mcpServers.neon.url,
    "https://mcp.neon.tech/mcp",
  );
});

test("sync: preserves Gemini CLI httpUrl and headers", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const geminiDir = join(projectDir, ".gemini");
  mkdirSync(geminiDir, { recursive: true });
  writeFileSync(
    join(geminiDir, "settings.json"),
    JSON.stringify({
      mcpServers: {
        context7: {
          httpUrl: "https://mcp.context7.com/mcp",
          headers: {
            CONTEXT7_API_KEY: "test",
            Accept: "application/json, text/event-stream",
          },
        },
      },
    }),
  );

  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  const cursorConfigPath = join(cursorDir, "mcp.json");
  writeFileSync(
    cursorConfigPath,
    JSON.stringify({
      mcpServers: {},
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const cursorConfig = JSON.parse(readFileSync(cursorConfigPath, "utf-8"));
  assert.deepStrictEqual(cursorConfig.mcpServers.context7, {
    url: "https://mcp.context7.com/mcp",
    headers: {
      CONTEXT7_API_KEY: "test",
      Accept: "application/json, text/event-stream",
    },
  });
});

test("sync: skips servers with header conflicts", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Cursor: neon with headers
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: {
          url: "https://mcp.neon.tech/mcp",
          headers: { Authorization: "Bearer token-a" },
        },
      },
    }),
  );

  // Claude Code: neon-mcp with different headers
  writeFileSync(
    join(projectDir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        "neon-mcp": {
          url: "https://mcp.neon.tech/mcp",
          headers: { Authorization: "Bearer token-b" },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /headers differ|Skipped|conflict/i);
});

test("sync: prints already in sync when nothing to change", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  // Cursor and Claude Code with identical server name and URL
  const cursorDir = join(projectDir, ".cursor");
  mkdirSync(cursorDir, { recursive: true });
  writeFileSync(
    join(cursorDir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  writeFileSync(
    join(projectDir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /already in sync/i);
});

function writeSyncFixture(
  projectDir: string,
  files: Record<string, Record<string, unknown>>,
): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(projectDir, path)), { recursive: true });
    writeFileSync(join(projectDir, path), JSON.stringify(content));
  }
}

function readServerUrls(
  projectDir: string,
  path: string,
  key: string,
): Record<string, unknown> {
  const config = JSON.parse(readFileSync(join(projectDir, path), "utf-8"));
  const servers = (key ? config[key] : config) as Record<
    string,
    { url?: unknown }
  >;
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, server.url]),
  );
}

test("sync: refuses a rename onto a name that holds a different server", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeSyncFixture(projectDir, {
    ".cursor/mcp.json": {
      mcpServers: {
        "long-alpha": { url: "https://alpha.example/mcp" },
        a: { url: "https://beta.example/mcp" },
      },
    },
    ".vscode/mcp.json": {
      servers: { a: { type: "http", url: "https://alpha.example/mcp" } },
    },
  });

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  const output = `${result.stdout}\n${result.stderr}`;

  assert.strictEqual(result.status, 1, output);
  assert.match(output, /Skipped \(name collisions\)/);
  assert.match(output, /Cursor: long-alpha → a/);
  assert.match(output, /VS Code: \+ a \(https:\/\/beta\.example\/mcp\)/);
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".cursor/mcp.json", "mcpServers"),
    {
      "long-alpha": "https://alpha.example/mcp",
      a: "https://beta.example/mcp",
    },
  );
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".vscode/mcp.json", "servers"),
    { a: "https://alpha.example/mcp" },
  );
});

test("sync: keeps a server added under the name a rename vacated", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeSyncFixture(projectDir, {
    ".cursor/mcp.json": {
      mcpServers: { b: { url: "https://alpha.example/mcp" } },
    },
    ".vscode/mcp.json": {
      servers: {
        a: { type: "http", url: "https://alpha.example/mcp" },
        b: { type: "http", url: "https://beta.example/mcp" },
      },
    },
  });

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".cursor/mcp.json", "mcpServers"),
    { a: "https://alpha.example/mcp", b: "https://beta.example/mcp" },
  );
});

test("sync: refuses two different servers added under one name", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeSyncFixture(projectDir, {
    ".cursor/mcp.json": {
      mcpServers: { a: { url: "https://alpha.example/mcp" } },
    },
    ".vscode/mcp.json": {
      servers: { a: { type: "http", url: "https://beta.example/mcp" } },
    },
    ".mcp.json": {
      mcpServers: { c: { type: "http", url: "https://gamma.example/mcp" } },
    },
  });

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".mcp.json", "mcpServers"),
    { c: "https://gamma.example/mcp" },
  );
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".cursor/mcp.json", "mcpServers"),
    { a: "https://alpha.example/mcp", c: "https://gamma.example/mcp" },
  );
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".vscode/mcp.json", "servers"),
    { a: "https://beta.example/mcp", c: "https://gamma.example/mcp" },
  );
});

test("sync: Claude Code does not overwrite a Copilot server in a shared .mcp.json", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeSyncFixture(projectDir, {
    ".mcp.json": {
      n: { url: "https://i.example/mcp" },
      c: { url: "https://k.example/mcp" },
    },
    ".cursor/mcp.json": {
      mcpServers: {
        c: { url: "https://i.example/mcp" },
        n: { url: "https://j.example/mcp" },
      },
    },
  });

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.deepStrictEqual(readServerUrls(projectDir, ".mcp.json", ""), {
    n: "https://i.example/mcp",
    c: "https://k.example/mcp",
  });
});

test("sync: keeps a Claude Code addition under a name Copilot renamed away in a shared .mcp.json", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeSyncFixture(projectDir, {
    ".mcp.json": { n: { url: "https://alpha.example/mcp" } },
    ".cursor/mcp.json": {
      mcpServers: {
        a: { url: "https://alpha.example/mcp" },
        n: { url: "https://beta.example/mcp" },
      },
    },
  });

  const result = runCli(["sync", "-y"], projectDir, homeDir);

  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.deepStrictEqual(
    readServerUrls(projectDir, ".mcp.json", "mcpServers"),
    { a: "https://alpha.example/mcp", n: "https://beta.example/mcp" },
  );
});

function assertSyncIsIdempotent(
  args: string[],
  projectDir: string,
  homeDir: string,
): void {
  const first = runCli(args, projectDir, homeDir);
  const firstOutput = `${first.stdout}\n${first.stderr}`;
  assert.strictEqual(first.status, 0, firstOutput);
  assert.match(firstOutput, /Synced \d+ servers? across/);
  assert.doesNotMatch(firstOutput, /Skipped|differ/);

  const second = runCli(args, projectDir, homeDir);
  const secondOutput = `${second.stdout}\n${second.stderr}`;
  assert.strictEqual(second.status, 0, secondOutput);
  assert.doesNotMatch(secondOutput, /Skipped|differ/);
  assert.match(secondOutput, /All servers are already in sync/);
}

test("sync: Cursor and Zed stay in sync on a second run (empty env and headers)", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: { command: "npx", args: ["-y", "@neon/mcp"] },
        remote: { url: "https://mcp.example.com/mcp" },
      },
    }),
  );
  mkdirSync(join(projectDir, ".zed"), { recursive: true });
  writeFileSync(
    join(projectDir, ".zed", "settings.json"),
    JSON.stringify({
      context_servers: {
        other: {
          source: "custom",
          command: "npx",
          args: ["-y", "@other/mcp"],
          env: {},
        },
      },
    }),
  );

  assertSyncIsIdempotent(["sync", "-y"], projectDir, homeDir);
});

test("sync: Cursor and OpenCode stay in sync on a second run (empty environment)", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { neon: { command: "npx", args: ["-y", "@neon/mcp"] } },
    }),
  );
  writeFileSync(join(projectDir, "opencode.jsonc"), "{}");

  assertSyncIsIdempotent(["sync", "-y"], projectDir, homeDir);
});

test("sync: Claude Desktop and Goose stay in sync on a second global run", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const desktopPath = claudeDesktopConfigPath(homeDir);
  mkdirSync(dirname(desktopPath), { recursive: true });
  writeFileSync(
    desktopPath,
    JSON.stringify({
      mcpServers: {
        neon: { command: "npx", args: ["-y", "@neon/mcp"] },
        remote: { url: "https://mcp.example.com/mcp" },
      },
    }),
  );
  const goosePath = join(homeDir, ".config", "goose", "config.yaml");
  mkdirSync(dirname(goosePath), { recursive: true });
  writeFileSync(goosePath, "extensions: {}\n");

  assertSyncIsIdempotent(["sync", "-g", "-y"], projectDir, homeDir);
});

test("sync: empty env and headers still conflict with non-empty ones", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: {
          command: "npx",
          args: ["-y", "@neon/mcp"],
          env: { NEON_REGION: "us-east-2" },
        },
        remote: {
          url: "https://mcp.example.com/mcp",
          headers: { "X-Region": "us-east-2" },
        },
      },
    }),
  );
  mkdirSync(join(projectDir, ".zed"), { recursive: true });
  writeFileSync(
    join(projectDir, ".zed", "settings.json"),
    JSON.stringify({
      context_servers: {
        neon: {
          source: "custom",
          command: "npx",
          args: ["-y", "@neon/mcp"],
          env: {},
        },
        remote: {
          source: "custom",
          type: "http",
          url: "https://mcp.example.com/mcp",
          headers: {},
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /@neon\/mcp: env differs between Cursor and Zed/);
  assert.match(
    output,
    /https:\/\/mcp\.example\.com\/mcp: headers differ between Cursor and Zed/,
  );
});

test("E2E CLI: Copilot CLI global install writes ~/.copilot even when XDG_CONFIG_HOME is set", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "github-copilot-cli",
      "-g",
      "-y",
      "--name",
      "copilot-home",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".copilot", "mcp-config.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".config", "mcp-config.json")),
    false,
  );
  const saved = JSON.parse(readFileSync(configPath, "utf-8")) as {
    mcpServers: Record<string, { url?: string }>;
  };
  assert.strictEqual(
    saved.mcpServers["copilot-home"]?.url,
    "https://mcp.example.com/mcp",
  );
});

test("E2E CLI: Copilot CLI is not detected from XDG_CONFIG_HOME alone", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(homeDir, ".config"), { recursive: true });

  const result = runCli(
    ["https://mcp.example.com/mcp", "-g", "-y", "--name", "detect-xdg"],
    projectDir,
    homeDir,
  );

  assert.match(result.stdout, /Detected 0 agents/);
  assert.doesNotMatch(result.stdout, /Installing to: GitHub Copilot CLI/);
});

test("E2E CLI: Copilot CLI is detected from ~/.copilot", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(homeDir, ".config"), { recursive: true });
  mkdirSync(join(homeDir, ".copilot"), { recursive: true });

  const result = runCli(
    ["https://mcp.example.com/mcp", "-g", "-y", "--name", "detect-home"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }
  assert.match(result.stdout, /Installing to: GitHub Copilot CLI/);
  assert.strictEqual(
    existsSync(join(homeDir, ".copilot", "mcp-config.json")),
    true,
  );
});

test("E2E CLI: Copilot CLI global install honors COPILOT_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const copilotHome = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "github-copilot-cli",
      "-g",
      "-y",
      "--name",
      "copilot-custom-home",
    ],
    projectDir,
    homeDir,
    { COPILOT_HOME: copilotHome },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(existsSync(join(copilotHome, "mcp-config.json")), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".copilot", "mcp-config.json")),
    false,
  );
});

test("E2E CLI: Grok alias honors GROK_HOME and maps native remote fields", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const grokHome = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/sse",
      "-a",
      "grok",
      "-g",
      "-y",
      "--name",
      "grok-remote",
      "--transport",
      "sse",
      "--header",
      "Authorization: Bearer ${API_TOKEN}",
      "--timeout",
      "2000",
    ],
    projectDir,
    homeDir,
    { GROK_HOME: grokHome },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(grokHome, "config.toml");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(existsSync(join(homeDir, ".grok", "config.toml")), false);

  const saved = TOML.parse(readFileSync(configPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const server = (saved.mcp_servers as Record<string, Record<string, unknown>>)[
    "grok-remote"
  ];
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/sse");
  assert.deepStrictEqual(server.headers, {
    Authorization: "Bearer ${API_TOKEN}",
  });
  assert.strictEqual(server.tool_timeout_sec, 2);
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Grok global install falls back to ~/.grok", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "grok-build",
      "-g",
      "-y",
      "--name",
      "grok-default-home",
    ],
    projectDir,
    homeDir,
    { GROK_HOME: "" },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".grok", "config.toml");
  assert.strictEqual(existsSync(configPath), true);
  const saved = TOML.parse(readFileSync(configPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const server = (saved.mcp_servers as Record<string, Record<string, unknown>>)[
    "grok-default-home"
  ];
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("E2E CLI: Grok project install ignores GROK_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const grokHome = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/sse",
      "-a",
      "grok-build",
      "-y",
      "--name",
      "grok-project",
      "--transport",
      "sse",
    ],
    projectDir,
    homeDir,
    { GROK_HOME: grokHome },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".grok", "config.toml");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(existsSync(join(grokHome, "config.toml")), false);

  const saved = TOML.parse(readFileSync(configPath, "utf-8")) as Record<
    string,
    unknown
  >;
  const server = (saved.mcp_servers as Record<string, Record<string, unknown>>)[
    "grok-project"
  ];
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/sse");
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Kiro alias installs into .kiro/settings/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "kiro",
      "-y",
      "--name",
      "kiro-remote",
      "--timeout",
      "60000",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".kiro", "settings", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["kiro-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.strictEqual(server.timeout, 60000);
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Pi honors PI_CODING_AGENT_DIR for global installs", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const piAgentDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "pi-agent",
      "-g",
      "-y",
      "--name",
      "pi-remote",
      "--timeout",
      "5000",
    ],
    projectDir,
    homeDir,
    { PI_CODING_AGENT_DIR: piAgentDir },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(piAgentDir, "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".pi", "agent", "mcp.json")),
    false,
  );

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["pi-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.strictEqual(server.requestTimeoutMs, 5000);
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Pi global install falls back to ~/.pi/agent", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["mcp-server-postgres", "-a", "pi", "-g", "-y", "--name", "pi-local"],
    projectDir,
    homeDir,
    { PI_CODING_AGENT_DIR: "" },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".pi", "agent", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["pi-local"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: OpenClaw installs, lists, and removes in the OPENCLAW_PROFILE config", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const env = { OPENCLAW_PROFILE: "work" };
  const configPath = join(homeDir, ".openclaw-work", "openclaw.json");
  mkdirSync(join(homeDir, ".openclaw-work"));
  writeFileSync(
    configPath,
    JSON.stringify({ gateway: { mode: "local" } }, null, 2),
  );

  const install = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "openclaw",
      "-y",
      "--name",
      "remote",
      "--timeout",
      "30000",
    ],
    projectDir,
    homeDir,
    env,
  );
  if (install.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`,
    );
  }
  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.deepStrictEqual(saved, {
    gateway: { mode: "local" },
    mcp: {
      servers: {
        remote: {
          url: "https://mcp.example.com/mcp",
          transport: "streamable-http",
          requestTimeoutMs: 30000,
        },
      },
    },
  });

  const list = runCli(
    ["list", "-a", "openclaw", "-g"],
    projectDir,
    homeDir,
    env,
  );
  assert.strictEqual(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes("remote"), list.stdout);

  const remove = runCli(
    ["remove", "remote", "-a", "openclaw", "-g", "-y"],
    projectDir,
    homeDir,
    env,
  );
  if (remove.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${remove.stdout}\nSTDERR:\n${remove.stderr}`,
    );
  }
  const after = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.deepStrictEqual(after, {
    gateway: { mode: "local" },
    mcp: { servers: {} },
  });
});

test("E2E CLI: global installs detect Rovo CLI only from ~/.rovo", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  // Keep Cursor detected so -g -y never falls back to installing for all agents.
  mkdirSync(join(homeDir, ".cursor"));
  const legacyDir = join(homeDir, ".rovodev");
  mkdirSync(legacyDir);
  const path = join(homeDir, ".rovo", "mcp.json");
  const url = "https://mcp.example.com/mcp";
  const install = (name: string) => {
    const result = runCli(
      [url, "-g", "-y", "--name", name],
      projectDir,
      homeDir,
    );
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.deepStrictEqual(readdirSync(legacyDir), []);
  };

  install("before");
  assert.ok(existsSync(join(homeDir, ".cursor", "mcp.json")));
  assert.ok(!existsSync(path));

  mkdirSync(join(homeDir, ".rovo"));
  install("after");
  const { mcpServers } = JSON.parse(readFileSync(path, "utf-8"));
  assert.deepStrictEqual(mcpServers, { after: { url, transport: "http" } });
});

test("E2E CLI: Rovo CLI manages servers in the user mcp.json only", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const configPath = join(homeDir, ".rovo", "mcp.json");
  mkdirSync(join(homeDir, ".rovo"));
  const sibling = {
    url: "https://example.org/mcp",
    transport: "http",
    enable_instructions: false,
  };
  writeFileSync(configPath, JSON.stringify({ mcpServers: { sibling } }));

  const run = (args: string[]) => {
    const result = runCli([...args, "-a", "rovo", "-y"], projectDir, homeDir);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
  };
  const read = () => JSON.parse(readFileSync(configPath, "utf-8")).mcpServers;

  run(["mcp-server-postgres", "--name", "pg", "--env", "MODE=demo"]);
  const pg = {
    command: "npx",
    args: ["-y", "mcp-server-postgres"],
    env: { MODE: "demo" },
    transport: "stdio",
  };
  assert.deepStrictEqual(read(), { pg, sibling });
  for (const transport of ["http", "sse"]) {
    const url = "https://mcp.example.com/" + transport;
    run([
      url,
      "--name",
      "remote",
      "--transport",
      transport,
      "--header",
      "X-Team: one",
      "--scopes",
      "read",
    ]);
    const remote = { url, transport, headers: { "X-Team": "one" } };
    assert.deepStrictEqual(read(), { pg, remote, sibling });
  }
  run(["remove", "remote", "-g"]);
  assert.deepStrictEqual(read(), { pg, sibling });
  run(["remove", "pg", "-g"]);
  assert.deepStrictEqual(read(), { sibling });
  assert.ok(!existsSync(join(projectDir, ".rovo")));
  assert.ok(!existsSync(join(homeDir, ".rovodev")));
});

test("E2E CLI: Devin project install writes .devin/mcp_config.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "devin",
      "-y",
      "--name",
      "devin-remote",
      "--scopes",
      "read,write",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(projectDir, ".devin", "mcp_config.json"), "utf-8"),
  );
  assert.deepStrictEqual(saved.mcpServers["devin-remote"], {
    url: "https://mcp.example.com/mcp",
    transport: "http",
    oauthScopes: ["read", "write"],
  });
});

test("E2E CLI: Devin global install and remove follow XDG_CONFIG_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const xdgDir = createTempDir();
  const env = { XDG_CONFIG_HOME: xdgDir };

  const install = runCli(
    ["mcp-server-postgres", "-a", "devin", "-g", "-y", "--name", "pg"],
    projectDir,
    homeDir,
    env,
  );
  if (install.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`,
    );
  }

  const configPath = join(xdgDir, "devin", "mcp_config.json");
  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.deepStrictEqual(saved.mcpServers.pg, {
    command: "npx",
    args: ["-y", "mcp-server-postgres"],
    transport: "stdio",
  });
  assert.strictEqual(existsSync(join(homeDir, ".config", "devin")), false);

  const remove = runCli(
    ["remove", "pg", "-g", "-a", "devin", "-y"],
    projectDir,
    homeDir,
    env,
  );
  if (remove.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${remove.stdout}\nSTDERR:\n${remove.stderr}`,
    );
  }
  const after = JSON.parse(readFileSync(configPath, "utf-8"));
  assert.deepStrictEqual(after.mcpServers, {});
});

test("E2E CLI: Devin treats an empty XDG_CONFIG_HOME as unset", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const install = runCli(
    ["mcp-server-postgres", "-a", "devin", "-g", "-y", "--name", "pg"],
    projectDir,
    homeDir,
    { XDG_CONFIG_HOME: "" },
  );
  assert.strictEqual(install.status, 0, `${install.stdout}\n${install.stderr}`);
  assert.ok(existsSync(join(homeDir, ".config", "devin", "mcp_config.json")));
  assert.strictEqual(existsSync(join(projectDir, "devin")), false);
});

test("E2E CLI: ampcode alias installs and removes in $XDG_CONFIG_HOME/amp/settings.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const xdgDir = createTempDir();
  const env = { XDG_CONFIG_HOME: xdgDir };
  const settingsPath = join(xdgDir, "amp", "settings.json");
  mkdirSync(join(xdgDir, "amp"));
  writeFileSync(
    settingsPath,
    JSON.stringify({ "amp.notifications.enabled": false }, null, 2),
  );

  const install = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "ampcode",
      "-g",
      "-y",
      "--name",
      "remote",
      "--header",
      "X-Team: one",
    ],
    projectDir,
    homeDir,
    env,
  );
  if (install.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`,
    );
  }
  assert.doesNotMatch(install.stdout + install.stderr, /amp mcp approve/);
  assert.deepStrictEqual(JSON.parse(readFileSync(settingsPath, "utf-8")), {
    "amp.notifications.enabled": false,
    "amp.mcpServers": {
      remote: {
        url: "https://mcp.example.com/mcp",
        headers: { "X-Team": "one" },
      },
    },
  });

  const remove = runCli(
    ["remove", "remote", "-a", "amp", "-g", "-y"],
    projectDir,
    homeDir,
    env,
  );
  assert.strictEqual(remove.status, 0, `${remove.stdout}\n${remove.stderr}`);
  assert.deepStrictEqual(JSON.parse(readFileSync(settingsPath, "utf-8")), {
    "amp.notifications.enabled": false,
    "amp.mcpServers": {},
  });
});

test("E2E CLI: an Amp project install says how to approve the server", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(projectDir, ".amp"));

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "amp", "-y", "--name", "remote"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout + result.stderr, /amp mcp approve remote/);
  assert.ok(
    JSON.parse(
      readFileSync(join(projectDir, ".amp", "settings.json"), "utf-8"),
    )["amp.mcpServers"].remote,
  );
});

test("E2E CLI: the Amp approval hint quotes a server name with shell characters", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(projectDir, ".amp"));

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "amp",
      "-y",
      "--name",
      "deals & coupons's",
    ],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.ok(
    (result.stdout + result.stderr).includes(
      "amp mcp approve 'deals & coupons'\\''s'",
    ),
    result.stdout + result.stderr,
  );
});

test("E2E CLI: sync copies an Amp server to Cursor", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"));
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
  );
  mkdirSync(join(projectDir, ".amp"));
  writeFileSync(
    join(projectDir, ".amp", "settings.json"),
    JSON.stringify({
      "amp.mcpServers": { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(cursor.mcpServers.neon.url, "https://mcp.neon.tech/mcp");

  const again = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.match(`${again.stdout}\n${again.stderr}`, /already in sync/i);
});

test("E2E CLI: Mastra alias installs into .mastracode/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "mastra",
      "-y",
      "--name",
      "mastra-remote",
      "--scopes",
      "read,write",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".mastracode", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(existsSync(join(projectDir, ".mcp.json")), false);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["mastra-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.deepStrictEqual(server.oauth, { scopes: ["read", "write"] });
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Mastra Code global install writes ~/.mastracode/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "mcp-server-postgres",
      "-a",
      "mastracode",
      "-g",
      "-y",
      "--name",
      "mastra-local",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".mastracode", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["mastra-local"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
  assert.strictEqual("type" in server, false);
});

test("E2E CLI: Kimi alias honors KIMI_CODE_HOME for global installs", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const kimiHome = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "kimi",
      "-g",
      "-y",
      "--name",
      "kimi-remote",
      "--timeout",
      "5000",
    ],
    projectDir,
    homeDir,
    { KIMI_CODE_HOME: kimiHome },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(kimiHome, "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".kimi-code", "mcp.json")),
    false,
  );

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["kimi-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.transport, "http");
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.strictEqual(server.toolTimeoutMs, 5000);
});

test("E2E CLI: Kimi global install falls back to ~/.kimi-code", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "mcp-server-postgres",
      "-a",
      "kimi-code",
      "-g",
      "-y",
      "--name",
      "kimi-local",
    ],
    projectDir,
    homeDir,
    { KIMI_CODE_HOME: "" },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(homeDir, ".kimi-code", "mcp.json"), "utf-8"),
  );
  const server = saved.mcpServers["kimi-local"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.transport, "stdio");
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
});

test("E2E CLI: Factory Droid project install writes .factory/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "droid",
      "-y",
      "--name",
      "droid-remote",
      "--timeout",
      "30000",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(projectDir, ".factory", "mcp.json"), "utf-8"),
  );
  assert.deepStrictEqual(saved.mcpServers["droid-remote"], {
    type: "http",
    url: "https://mcp.example.com/mcp",
    timeout: 30000,
  });
});

test("E2E CLI: Hermes global install, list, and remove honor HERMES_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const hermesHome = createTempDir();
  const env = { HERMES_HOME: hermesHome };

  const install = runCli(
    ["https://mcp.example.com/mcp", "-a", "hermes", "-y", "--name", "remote"],
    projectDir,
    homeDir,
    env,
  );
  if (install.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${install.stdout}\nSTDERR:\n${install.stderr}`,
    );
  }

  const configPath = join(hermesHome, "config.yaml");
  const saved = yaml.load(readFileSync(configPath, "utf-8")) as {
    mcp_servers: Record<string, unknown>;
  };
  assert.deepStrictEqual(saved.mcp_servers.remote, {
    url: "https://mcp.example.com/mcp",
  });
  assert.strictEqual(existsSync(join(homeDir, ".hermes")), false);

  const list = runCli(["list", "-a", "hermes", "-g"], projectDir, homeDir, env);
  assert.strictEqual(list.status, 0);
  assert.match(list.stdout, /remote/);

  const remove = runCli(
    ["remove", "remote", "-a", "hermes", "-g", "-y"],
    projectDir,
    homeDir,
    env,
  );
  assert.strictEqual(remove.status, 0);
  const afterRemove = yaml.load(readFileSync(configPath, "utf-8")) as {
    mcp_servers: Record<string, unknown>;
  };
  assert.deepStrictEqual(afterRemove.mcp_servers, {});
});

test("E2E CLI: Hermes expands a literal ~ in HERMES_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["https://mcp.example.com/mcp", "-a", "hermes", "-y", "--name", "remote"],
    projectDir,
    homeDir,
    { HERMES_HOME: "~/.hermes-custom" },
  );
  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(
    existsSync(join(homeDir, ".hermes-custom", "config.yaml")),
    true,
  );
  assert.strictEqual(existsSync(join(projectDir, "~")), false);
});

test("E2E CLI: an unreadable Hermes active_profile fails only the Hermes install", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const hermesHome = createTempDir();
  mkdirSync(join(hermesHome, "active_profile"));
  const env = { HERMES_HOME: hermesHome };

  const help = runCli(["--help"], projectDir, homeDir, env);
  assert.strictEqual(help.status, 0);

  const install = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "hermes",
      "-a",
      "cursor",
      "-g",
      "-y",
      "--name",
      "remote",
    ],
    projectDir,
    homeDir,
    env,
  );
  assert.strictEqual(install.status, 1);
  assert.match(
    install.stdout + install.stderr,
    /Could not read the Hermes profile selection at .*active_profile/,
  );
  assert.strictEqual(existsSync(join(homeDir, ".cursor", "mcp.json")), true);

  mkdirSync(join(projectDir, ".cursor"));
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { keep: { url: "https://keep.example.com/mcp" } },
    }),
  );
  for (const args of [
    ["list", "-a", "cursor", "-a", "hermes"],
    ["remove", "missing", "-a", "hermes", "-y"],
  ]) {
    const run = runCli(args, projectDir, homeDir, env);
    assert.strictEqual(run.status, 1);
    assert.doesNotMatch(run.stderr, /\n\s+at /);
    assert.match(
      run.stdout + run.stderr,
      /Could not read the Hermes profile selection/,
    );
  }
  const list = runCli(
    ["list", "-a", "cursor", "-a", "hermes"],
    projectDir,
    homeDir,
    env,
  );
  assert.match(list.stdout, /keep/);
});

test("E2E CLI: Junie global install honors JUNIE_HOME", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const junieHome = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "junie",
      "-g",
      "-y",
      "--name",
      "junie-remote",
    ],
    projectDir,
    homeDir,
    { JUNIE_HOME: junieHome },
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(junieHome, "mcp", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".junie", "mcp", "mcp.json")),
    false,
  );

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["junie-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("E2E CLI: Junie project install writes a stdio server to .junie/mcp/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["mcp-server-postgres", "-a", "junie", "-y", "--name", "junie-local"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(projectDir, ".junie", "mcp", "mcp.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcpServers["junie-local"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.command, "npx");
  assert.deepStrictEqual(server.args, ["-y", "mcp-server-postgres"]);
});

test("E2E CLI: Kilo alias installs into the XDG config dir for global installs", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "kilo",
      "-g",
      "-y",
      "--name",
      "kilo-remote",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const configPath = join(homeDir, ".config", "kilo", "kilo.json");
  assert.strictEqual(existsSync(configPath), true);

  const saved = JSON.parse(readFileSync(configPath, "utf-8"));
  const server = saved.mcp["kilo-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.type, "remote");
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("E2E CLI: OpenCode global install defaults to opencode.jsonc", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "opencode",
      "-g",
      "-y",
      "--name",
      "oc-remote",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const jsoncPath = join(homeDir, ".config", "opencode", "opencode.jsonc");
  assert.strictEqual(existsSync(jsoncPath), true);
  assert.strictEqual(
    existsSync(join(homeDir, ".config", "opencode", "opencode.json")),
    false,
  );

  const saved = JSON.parse(readFileSync(jsoncPath, "utf-8"));
  const server = saved.mcp["oc-remote"] as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.type, "remote");
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
});

test("E2E CLI: OpenCode global install prefers existing jsonc over json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const configDir = join(homeDir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.jsonc"), "{}");
  writeFileSync(join(configDir, "opencode.json"), "{}");

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "opencode",
      "-g",
      "-y",
      "--name",
      "oc-remote",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const jsoncPath = join(configDir, "opencode.jsonc");
  const jsonPath = join(configDir, "opencode.json");
  assert.strictEqual(existsSync(jsoncPath), true);

  const jsonc = JSON.parse(readFileSync(jsoncPath, "utf-8"));
  const json = JSON.parse(readFileSync(jsonPath, "utf-8"));
  assert.ok(jsonc.mcp["oc-remote"]);
  assert.ok(!json.mcp);
});

test("E2E CLI: OpenCode global install reuses existing opencode.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  const configDir = join(homeDir, ".config", "opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), "{}");

  const result = runCli(
    ["mcp-server-postgres", "-a", "opencode", "-g", "-y", "--name", "postgres"],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(existsSync(join(configDir, "opencode.jsonc")), false);
  const saved = JSON.parse(
    readFileSync(join(configDir, "opencode.json"), "utf-8"),
  );
  const server = saved.mcp.postgres as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.type, "local");
});

test("E2E CLI: github-copilot-cli project install writes .mcp.json, not .vscode/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "github-copilot-cli",
      "-y",
      "--name",
      "ghc",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  assert.strictEqual(existsSync(join(projectDir, ".mcp.json")), true);
  assert.strictEqual(
    existsSync(join(projectDir, ".vscode", "mcp.json")),
    false,
  );

  const saved = JSON.parse(
    readFileSync(join(projectDir, ".mcp.json"), "utf-8"),
  );
  const server = saved.mcpServers.ghc as Record<string, unknown>;
  assert.ok(server);
  assert.strictEqual(server.type, "http");
  assert.strictEqual(server.url, "https://mcp.example.com/mcp");
  assert.ok(!("tools" in server));
});

test("E2E CLI: github-copilot-cli writes strict JSON into a comment-only .mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  writeFileSync(join(projectDir, ".mcp.json"), "// MCP configuration\n");

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "github-copilot-cli",
      "-y",
      "--name",
      "ghc",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const text = readFileSync(join(projectDir, ".mcp.json"), "utf-8");
  assert.doesNotMatch(text, /^\s*\/\//m);
  const saved = JSON.parse(text);
  assert.ok(saved.mcpServers.ghc);
});

test("E2E CLI: claude-code does not create .mcp.json that hides .github/mcp.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();
  mkdirSync(join(projectDir, ".github"), { recursive: true });
  writeFileSync(
    join(projectDir, ".github", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        keep: { type: "http", url: "https://keep.example.com/mcp" },
      },
    }),
  );

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "claude-code",
      "-y",
      "--name",
      "added",
    ],
    projectDir,
    homeDir,
  );

  assert.strictEqual(existsSync(join(projectDir, ".mcp.json")), false);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.notStrictEqual(result.status, 0, output);
  assert.match(output, /\.github\/mcp\.json/);
  assert.match(output, /Merge the servers/);
  assert.match(output, /Failed/);
  assert.doesNotMatch(output, /Done!/);
});

test("E2E CLI: --timeout and --scopes map per agent and warn on drop", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "gemini-cli",
      "-a",
      "cursor",
      "-a",
      "vscode",
      "-y",
      "--name",
      "scoped",
      "--timeout",
      "30000",
      "--scopes",
      "read,write",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  // Gemini: timeout + oauth.scopes
  const gemini = JSON.parse(
    readFileSync(join(projectDir, ".gemini", "settings.json"), "utf-8"),
  );
  const geminiServer = gemini.mcpServers.scoped as Record<string, unknown>;
  assert.strictEqual(geminiServer.timeout, 30000);
  assert.deepStrictEqual(geminiServer.oauth, { scopes: ["read", "write"] });

  // Cursor: scopes -> auth.scopes, timeout dropped
  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  const cursorServer = cursor.mcpServers.scoped as Record<string, unknown>;
  assert.deepStrictEqual(cursorServer.auth, { scopes: ["read", "write"] });
  assert.ok(!("timeout" in cursorServer));

  // VS Code: both dropped, no raw fields
  const vscode = JSON.parse(
    readFileSync(join(projectDir, ".vscode", "mcp.json"), "utf-8"),
  );
  const vscodeServer = vscode.servers.scoped as Record<string, unknown>;
  assert.ok(!("timeout" in vscodeServer));
  assert.ok(!("oauthScopes" in vscodeServer));
  assert.ok(!("auth" in vscodeServer));

  // User is warned about dropped fields
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /request timeout is not supported by/i);
  assert.match(output, /OAuth scopes is not supported by/i);
});

test("E2E CLI: --timeout with a package install warns and is ignored", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "mcp-server-postgres",
      "-a",
      "claude-code",
      "-y",
      "--name",
      "pg",
      "--timeout",
      "5000",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = JSON.parse(
    readFileSync(join(projectDir, ".mcp.json"), "utf-8"),
  );
  const server = saved.mcpServers.pg as Record<string, unknown>;
  assert.ok(!("timeout" in server), "timeout is remote-only");

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /--timeout is only used for remote URLs/i);
});

test("E2E CLI: Codex auto-approve selected tool writes per-tool approval", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "executor mcp",
      "-a",
      "codex",
      "-y",
      "--name",
      "executor",
      "--auto-approve",
      "--approve-tool",
      "execute",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = TOML.parse(
    readFileSync(join(projectDir, ".codex", "config.toml"), "utf-8"),
  ) as Record<string, unknown>;
  const executor = (
    saved.mcp_servers as Record<string, Record<string, unknown>>
  ).executor;
  assert.ok(executor);
  const tools = executor.tools as Record<string, unknown>;
  assert.deepStrictEqual(tools.execute, { approval_mode: "approve" });
});

test("E2E CLI: Codex --auto-approve (all tools) writes server default", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "executor mcp",
      "-a",
      "codex",
      "-y",
      "--name",
      "executor",
      "--auto-approve",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const saved = TOML.parse(
    readFileSync(join(projectDir, ".codex", "config.toml"), "utf-8"),
  ) as Record<string, unknown>;
  const executor = (
    saved.mcp_servers as Record<string, Record<string, unknown>>
  ).executor;
  assert.ok(executor);
  assert.strictEqual(executor.default_tools_approval_mode, "approve");
});

test("E2E CLI: Claude Code auto-approve selected tool writes settings.local.json", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "executor mcp",
      "-a",
      "claude-code",
      "-y",
      "--name",
      "executor",
      "--auto-approve",
      "--approve-tool",
      "execute",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  // MCP server config stays clean
  const mcp = JSON.parse(readFileSync(join(projectDir, ".mcp.json"), "utf-8"));
  const server = mcp.mcpServers.executor as Record<string, unknown>;
  assert.ok(!("autoApproveTools" in server));

  // Approval lands in the separate settings file
  const settings = JSON.parse(
    readFileSync(join(projectDir, ".claude", "settings.local.json"), "utf-8"),
  ) as Record<string, unknown>;
  const permissions = settings.permissions as Record<string, unknown>;
  assert.deepStrictEqual(permissions.allow, ["mcp__executor__execute"]);
});

test("E2E CLI: Claude Code --auto-approve (all tools) writes server-level rule", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "executor mcp",
      "-a",
      "claude-code",
      "-y",
      "--name",
      "executor",
      "--auto-approve",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const settings = JSON.parse(
    readFileSync(join(projectDir, ".claude", "settings.local.json"), "utf-8"),
  ) as Record<string, unknown>;
  const permissions = settings.permissions as Record<string, unknown>;
  assert.deepStrictEqual(permissions.allow, ["mcp__executor"]);
});

test("E2E CLI: auto-approve on an unsupported agent warns and writes no approval", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "cursor",
      "-y",
      "--name",
      "remote",
      "--auto-approve",
    ],
    projectDir,
    homeDir,
  );

  if (result.status !== 0) {
    throw new Error(
      `CLI failed.\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
    );
  }

  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  const server = cursor.mcpServers.remote as Record<string, unknown>;
  assert.ok(!("autoApproveTools" in server));
  assert.ok(!("tools" in server));

  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /tool auto-approval is not supported by Cursor/i);
});

test("E2E CLI: OpenCode list shows native and legacy servers, not timeout", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        timeout: { startup: 4000 },
        legacy: { type: "remote", url: "https://legacy.example.com/mcp" },
        dup: { type: "remote", url: "https://legacy-dup.example.com/mcp" },
        servers: {
          native: { type: "remote", url: "https://native.example.com/mcp" },
          dup: { type: "remote", url: "https://native-dup.example.com/mcp" },
        },
      },
    }),
  );

  const result = runCli(["list", "-a", "opencode"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /legacy/);
  assert.match(output, /native/);
  assert.match(output, /dup/);
  assert.match(output, /https:\/\/native-dup\.example\.com\/mcp/);
  assert.doesNotMatch(output, /legacy-dup/);
  assert.doesNotMatch(output, /timeout/);
});

test("E2E CLI: OpenCode remove of a duplicate name deletes both copies", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  const path = join(projectDir, "opencode.jsonc");
  writeFileSync(
    path,
    JSON.stringify({
      mcp: {
        timeout: { startup: 4000 },
        dup: { type: "remote", url: "https://legacy.example.com/mcp" },
        servers: {
          dup: { type: "remote", url: "https://native.example.com/mcp" },
        },
      },
    }),
  );

  const result = runCli(
    ["remove", "dup", "-a", "opencode", "-y"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(readFileSync(path, "utf-8")).mcp as Record<
    string,
    unknown
  >;
  assert.deepStrictEqual(mcp.timeout, { startup: 4000 });
  assert.deepStrictEqual(mcp.servers, {});
  assert.strictEqual(mcp.dup, undefined);

  const listed = runCli(["list", "-a", "opencode"], projectDir, homeDir);
  assert.doesNotMatch(`${listed.stdout}\n${listed.stderr}`, /\bdup\b/);
});

test("E2E CLI: sync copies a native OpenCode server to Cursor", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          neon: {
            type: "remote",
            url: "https://mcp.neon.tech/mcp",
            headers: { Authorization: "Bearer neon" },
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(cursor.mcpServers.neon.url, "https://mcp.neon.tech/mcp");
  assert.deepStrictEqual(cursor.mcpServers.neon.headers, {
    Authorization: "Bearer neon",
  });

  const again = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.match(`${again.stdout}\n${again.stderr}`, /already in sync/i);
});

test("E2E CLI: sync adds a Cursor server into an empty OpenCode native map", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        neon: { url: "https://mcp.neon.tech/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({ mcp: { servers: {} } }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as Record<string, Record<string, unknown>>;
  const servers = mcp.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.ok(servers.neon);
  assert.strictEqual(servers.neon.url, "https://mcp.neon.tech/mcp");
  assert.strictEqual("enabled" in servers.neon, false);
  assert.strictEqual(mcp.neon, undefined);
});

test("E2E CLI: sync matches OpenCode command arrays to Cursor command/args", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: {
          command: "npx",
          args: ["-y", "mcp-server-postgres"],
        },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          postgres: {
            type: "local",
            command: ["npx", "-y", "mcp-server-postgres"],
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(output, /conflict/i);
});

test("E2E CLI: sync renames a native OpenCode alias inside mcp.servers", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://mcp.postgres.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          postgres: {
            type: "remote",
            url: "https://mcp.postgres.example.com/mcp",
            cwd: "./tools",
            disabled: true,
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as Record<string, Record<string, unknown>>;
  const servers = mcp.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.ok(servers.pg);
  assert.strictEqual(servers.postgres, undefined);
  assert.strictEqual(mcp.pg, undefined);
  assert.strictEqual(servers.pg.cwd, "./tools");
  assert.strictEqual(servers.pg.disabled, true);
});

test("E2E CLI: sync rename keeps native OpenCode dest when a V1 alias exists", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://mcp.postgres.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        postgres: {
          type: "remote",
          url: "https://mcp.postgres.example.com/mcp",
          enabled: false,
          timeout: 15000,
          oauth: { clientId: "configured-client" },
        },
        servers: {
          pg: {
            type: "remote",
            url: "https://mcp.postgres.example.com/mcp",
            disabled: true,
            timeout: { request: 15000, startup: 45_000 },
            oauth: { client_id: "configured-client" },
            cwd: "./tools",
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as Record<string, unknown>;
  const servers = mcp.servers as Record<string, Record<string, unknown>>;
  assert.strictEqual(mcp.postgres, undefined);
  assert.deepStrictEqual(servers.pg, {
    type: "remote",
    url: "https://mcp.postgres.example.com/mcp",
    disabled: true,
    timeout: { request: 15000, startup: 45_000 },
    oauth: { client_id: "configured-client" },
    cwd: "./tools",
  });
});

test("E2E CLI: sync mixed-file rename keeps a native OpenCode server native", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        a: { url: "https://mcp.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        keep: { type: "remote", url: "https://keep.example.com/mcp" },
        servers: {
          alpha: {
            type: "remote",
            url: "https://mcp.example.com/mcp",
            timeout: { startup: 45_000, request: 15000 },
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as Record<string, Record<string, unknown>>;
  const servers = mcp.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.strictEqual(mcp.a, undefined);
  assert.ok(servers.a);
  assert.strictEqual(servers.a.url, "https://mcp.example.com/mcp");
  assert.strictEqual("enabled" in servers.a, false);
  assert.deepStrictEqual(servers.a.timeout, {
    startup: 45_000,
    request: 15000,
  });
  assert.strictEqual(servers.alpha, undefined);
  assert.ok(mcp.keep);
});

test("E2E CLI: sync does not delete a different OpenCode server on a dest-name collision", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://a.example.com/mcp" },
        b: { url: "https://b.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          postgres: {
            type: "remote",
            url: "https://a.example.com/mcp",
            timeout: { startup: 45_000 },
          },
          pg: {
            type: "remote",
            url: "https://b.example.com/mcp",
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.ok(
    result.status === 0 || result.status === 1,
    `${result.stdout}\n${result.stderr}`,
  );
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as { servers: Record<string, Record<string, unknown>> };
  const byUrl = new Map(
    Object.values(mcp.servers).map((server) => [server.url, server]),
  );
  assert.deepStrictEqual(byUrl.get("https://a.example.com/mcp")?.timeout, {
    startup: 45_000,
  });
  assert.strictEqual(
    byUrl.get("https://b.example.com/mcp")?.url,
    "https://b.example.com/mcp",
  );
  assert.ok(
    result.status === 0 || result.status === 1,
    `${result.stdout}\n${result.stderr}`,
  );
});

test("E2E CLI: sync keeps an OpenCode server added under a renamed alias", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        a: { url: "https://a.example.com/mcp" },
        long: { url: "https://b.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          long: {
            type: "remote",
            url: "https://a.example.com/mcp",
            timeout: { startup: 45_000 },
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as { servers: Record<string, Record<string, unknown>> };
  assert.deepStrictEqual(mcp.servers.a, {
    type: "remote",
    url: "https://a.example.com/mcp",
    timeout: { startup: 45_000 },
  });
  assert.strictEqual(mcp.servers.long?.url, "https://b.example.com/mcp");
});

test("E2E CLI: sync does not overwrite OpenCode after a refused rename", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://a.example.com/mcp" },
        postgres: { url: "https://c.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        servers: {
          postgres: {
            type: "remote",
            url: "https://a.example.com/mcp",
            timeout: { startup: 45_000 },
          },
          pg: {
            type: "remote",
            url: "https://b.example.com/mcp",
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as { servers: Record<string, Record<string, unknown>> };
  assert.deepStrictEqual(mcp.servers.postgres, {
    type: "remote",
    url: "https://a.example.com/mcp",
    timeout: { startup: 45_000 },
  });
  assert.strictEqual(mcp.servers.pg?.url, "https://b.example.com/mcp");
});

test("E2E CLI: sync remove of an OpenCode alias deletes both native and legacy copies", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://mcp.postgres.example.com/mcp" },
      },
    }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        postgres: {
          type: "remote",
          url: "https://mcp.postgres.example.com/mcp",
        },
        servers: {
          postgres: {
            type: "remote",
            url: "https://mcp.postgres.example.com/mcp",
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const mcp = JSON.parse(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
  ).mcp as Record<string, unknown>;
  assert.ok(
    (mcp.servers as Record<string, unknown>).pg || mcp.pg,
    "canonical name should exist",
  );
  assert.strictEqual(mcp.postgres, undefined);
  assert.strictEqual(
    (mcp.servers as Record<string, unknown>).postgres,
    undefined,
  );
});

test("E2E CLI: sync does not copy a hidden OpenCode legacy duplicate", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({ mcpServers: {} }),
  );
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        hidden: {
          type: "remote",
          url: "https://legacy-hidden.example.com/mcp",
        },
        servers: {
          hidden: {
            type: "remote",
            url: "https://native-hidden.example.com/mcp",
          },
        },
      },
    }),
  );

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const cursor = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.strictEqual(
    cursor.mcpServers.hidden.url,
    "https://native-hidden.example.com/mcp",
  );
  assert.strictEqual(cursor.mcpServers["legacy-hidden"], undefined);
});

test("E2E CLI: failed OpenCode destination write leaves the source alias", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        pg: { url: "https://mcp.postgres.example.com/mcp" },
      },
    }),
  );
  const openPath = join(projectDir, "opencode.jsonc");
  writeFileSync(
    openPath,
    JSON.stringify({
      mcp: {
        servers: {
          postgres: {
            type: "remote",
            url: "https://mcp.postgres.example.com/mcp",
          },
        },
      },
    }),
  );
  chmodSync(openPath, 0o444);

  const result = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  chmodSync(openPath, 0o644);
  const mcp = JSON.parse(readFileSync(openPath, "utf-8")).mcp as Record<
    string,
    Record<string, unknown>
  >;
  const servers = mcp.servers as unknown as Record<
    string,
    Record<string, unknown>
  >;
  assert.ok(servers.postgres);
  assert.strictEqual(servers.pg, undefined);
});

test("E2E CLI: OpenCode malformed config does not abort listing Cursor and exits nonzero", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  const truncated = `{
  "mcp": {
    "servers": {
      "keep": { "type": "remote", "url": "https://keep.example.com/mcp"
`;
  writeFileSync(join(projectDir, "opencode.jsonc"), truncated);
  mkdirSync(join(projectDir, ".cursor"), { recursive: true });
  writeFileSync(
    join(projectDir, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: { keep: { url: "https://cursor.example.com/mcp" } },
    }),
  );

  const list = runCli(["list"], projectDir, homeDir);
  assert.notStrictEqual(list.status, 0, `${list.stdout}\n${list.stderr}`);
  const listOut = `${list.stdout}\n${list.stderr}`;
  assert.match(listOut, /Cursor/);
  assert.match(listOut, /keep/);
  assert.match(listOut, /OpenCode/);
  assert.match(listOut, /Invalid JSON/);

  const remove = runCli(
    ["remove", "keep", "-a", "opencode", "-y"],
    projectDir,
    homeDir,
  );
  assert.notStrictEqual(remove.status, 0, `${remove.stdout}\n${remove.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
    truncated,
  );

  const sync = runCli(["sync", "-y"], projectDir, homeDir);
  assert.notStrictEqual(sync.status, 0, `${sync.stdout}\n${sync.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
    truncated,
  );

  const add = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "opencode",
      "-y",
      "--name",
      "example",
    ],
    projectDir,
    homeDir,
  );
  assert.notStrictEqual(add.status, 0, `${add.stdout}\n${add.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
    truncated,
  );
});

test("E2E CLI: OpenCode rejects a lone closing brace and leaves the file", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  const malformed = "}";
  writeFileSync(join(projectDir, "opencode.jsonc"), malformed);

  const add = runCli(
    [
      "https://mcp.example.com/mcp",
      "-a",
      "opencode",
      "-y",
      "--name",
      "example",
    ],
    projectDir,
    homeDir,
  );
  assert.notStrictEqual(add.status, 0, `${add.stdout}\n${add.stderr}`);
  assert.strictEqual(
    readFileSync(join(projectDir, "opencode.jsonc"), "utf-8"),
    malformed,
  );
});

test("E2E CLI: OpenCode lists a V1 server named toString", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();
  writeFileSync(
    join(projectDir, "opencode.jsonc"),
    JSON.stringify({
      mcp: {
        toString: {
          type: "remote",
          url: "https://to-string.example.com/mcp",
        },
      },
    }),
  );

  const result = runCli(["list", "-a", "opencode"], projectDir, homeDir);
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.match(output, /toString/);
  assert.match(output, /https:\/\/to-string\.example\.com\/mcp/);
});

// ── option and command target parsing ───────────────────────────────────

test("remove: -a before the server name filters agents", () => {
  const homeDir = createTempDir();
  const projectDir = createTempDir();

  const cursorConfigPath = join(projectDir, ".cursor", "mcp.json");
  mkdirSync(dirname(cursorConfigPath), { recursive: true });
  writeFileSync(
    cursorConfigPath,
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );
  const claudeConfigPath = join(projectDir, ".mcp.json");
  writeFileSync(
    claudeConfigPath,
    JSON.stringify({
      mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
    }),
  );

  const result = runCli(
    ["remove", "-a", "cursor", "neon", "-y"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const cursorConfig = JSON.parse(readFileSync(cursorConfigPath, "utf-8"));
  assert.strictEqual(cursorConfig.mcpServers.neon, undefined);
  const claudeConfig = JSON.parse(readFileSync(claudeConfigPath, "utf-8"));
  assert.ok(claudeConfig.mcpServers.neon, "claude-code entry must stay");
});

test("E2E CLI: find -a before the keyword installs to that agent", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["find", "-a", "cursor", "neon", "-y"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const cursorConfig = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  ) as { mcpServers?: Record<string, { url?: string }> };
  assert.ok(
    Object.values(cursorConfig.mcpServers ?? {}).some(
      (server) => server.url === "https://mcp.neon.tech/mcp",
    ),
    "Neon remote should be installed to Cursor",
  );
});

test("E2E CLI: find --approve-tool before the keyword takes one tool", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    [
      "find",
      "--auto-approve",
      "--approve-tool",
      "run_sql",
      "neon",
      "-a",
      "codex",
      "-y",
      "--name",
      "neon",
    ],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const saved = TOML.parse(
    readFileSync(join(projectDir, ".codex", "config.toml"), "utf-8"),
  ) as { mcp_servers: Record<string, { tools?: Record<string, unknown> }> };
  assert.deepStrictEqual(saved.mcp_servers.neon?.tools, {
    run_sql: { approval_mode: "approve" },
  });
});

test("E2E CLI: -a with an Object.prototype name is an invalid agent", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const install = runCli(
    ["https://mcp.example.com/mcp", "-a", "constructor", "-y"],
    projectDir,
    homeDir,
  );
  const installOutput = `${install.stdout}\n${install.stderr}`;
  assert.strictEqual(install.status, 1, installOutput);
  assert.match(installOutput, /Invalid agents: constructor/);
  assert.doesNotMatch(installOutput, /TypeError/);

  const list = runCli(["list", "-a", "toString"], projectDir, homeDir);
  const listOutput = `${list.stdout}\n${list.stderr}`;
  assert.strictEqual(list.status, 1, listOutput);
  assert.match(listOutput, /Invalid agents: toString/);
  assert.doesNotMatch(listOutput, /undefined/);
});

test("E2E CLI: quoted arguments in a command target stay whole", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ['npx -y @neon/mcp --label "a b"', "-a", "cursor", "-y", "--name", "neon"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const config = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.deepStrictEqual(config.mcpServers.neon, {
    command: "npx",
    args: ["-y", "@neon/mcp", "--label", "a b"],
  });
});

test("E2E CLI: path target with flags splits the executable from its args", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["/usr/local/bin/my-server --flag", "-a", "cursor", "-y"],
    projectDir,
    homeDir,
  );
  assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);

  const config = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.deepStrictEqual(config.mcpServers["my-server"], {
    command: "/usr/local/bin/my-server",
    args: ["--flag"],
  });
});

test("E2E CLI: quotes inside words and quoted path arguments", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  for (const [target, name] of [
    [`node server.js --config {"a":1} --msg don't`, "json"],
    ['/usr/local/bin/server "hello --world"', "path"],
  ]) {
    const result = runCli(
      [target!, "-a", "cursor", "-y", "--name", name!],
      projectDir,
      homeDir,
    );
    assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  }

  const config = JSON.parse(
    readFileSync(join(projectDir, ".cursor", "mcp.json"), "utf-8"),
  );
  assert.deepStrictEqual(config.mcpServers.json, {
    command: "node",
    args: ["server.js", "--config", '{"a":1}', "--msg", "don't"],
  });
  assert.deepStrictEqual(config.mcpServers.path, {
    command: "/usr/local/bin/server",
    args: ["hello --world"],
  });
});

test("E2E CLI: unterminated quote in a command target fails before writing", () => {
  const projectDir = createTempDir();
  const homeDir = createTempDir();

  const result = runCli(
    ["npx -y pkg --name 'O Brien", "-a", "cursor", "-y"],
    projectDir,
    homeDir,
  );
  const output = `${result.stdout}\n${result.stderr}`;
  assert.strictEqual(result.status, 1, output);
  assert.match(output, /Unterminated ' quote in command/);
  assert.doesNotMatch(output, /at parseSource|Error:/);
  assert.strictEqual(
    existsSync(join(projectDir, ".cursor", "mcp.json")),
    false,
  );
});

cleanup();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
