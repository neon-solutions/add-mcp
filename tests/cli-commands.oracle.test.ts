/*
This oracle tests end-to-end CLI command execution in `src/index.ts` (`add`,
`list`, `remove`, and `sync`), running the real CLI binary via `tsx` inside
isolated temp directories with sandboxed HOME. Because it spawns a subprocess
from disk, `oracle-gaps` in-process Vite mutations do not reach it.

Laws:
- C1, CLI add -> list -> remove round-trip preserves unrelated keys and sibling
  servers, preserves colons in `--header` values and `=` in `--env` values, and
  exits 0 on valid operations and non-zero on invalid agent names without
  unhandled crashes.
- C2, CLI `sync -y` converges server sets across compatible JSON/TOML agents
  (Cursor, Claude Code, VS Code, Grok Build), preserves synced headers, and is
  idempotent on a second run.
- C3, CLI `add <url> -g -y` and `sync -g -y` skip stdio-only Claude Desktop
  without writing `claude_desktop_config.json`, while installing/syncing
  supported servers to Cursor.
- C4, CLI `remove -a <agent> <name> -y` targets only `<agent>` without
  consuming `<name>` as an agent, `-a constructor` / `list -a toString` exit 1
  with `Invalid agents` instead of crashing, quoted and path-with-flags command
  targets split cleanly, and unterminated quotes fail before writing.

Limits. Excludes known bugs tracked in GitHub issues:
- #153: `sync` rename collisions and reused `oldName` deletions.
- #154: `sync` false conflicts between agents emitting `{}` vs `undefined`
  (Zed, Goose, OpenCode).
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  differs,
  oracleProperty,
  pass,
  type ConstructedHistory,
  type Verdict,
} from "@tanstack/oracles";
import { listInstalledServers, upsertServer } from "../src/lib.js";

const REPO_ROOT = process.cwd();
const TSX_BIN = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const SANDBOX_PRELOAD = join(REPO_ROOT, "tests", "home-sandbox.mjs");
const CLI_ENTRY = join(REPO_ROOT, "src", "index.ts");

function runCli(
  args: ReadonlyArray<string>,
  cwd: string,
): { code: number; output: string } {
  try {
    const stdout = execFileSync(
      TSX_BIN,
      ["--import", SANDBOX_PRELOAD, CLI_ENTRY, ...args],
      { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    );
    return { code: 0, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      code: e.status ?? 1,
      output: `${e.stdout ?? ""}${e.stderr ?? ""}`,
    };
  }
}

const TIMEOUT = 60_000;

interface CliRoundTripHistory {
  readonly agent: "cursor" | "claude-code" | "vscode";
  readonly remote: boolean;
  readonly serverName: string;
}

const C1_STATES = {
  remoteHeaderColon: "remote add with colon inside --header value",
  stdioEnvEquals: "stdio add with '=' inside --env value",
  invalidAgentRejected: "invalid agent rejected cleanly",
} as const;

oracleProperty({
  id: "C1 CLI add, list, and remove round-trip cleanly and preserve flag values",
  owns: [
    "src/index.ts#main",
    "src/index.ts#runListCommand",
    "src/index.ts#runRemoveCommand",
  ],
  law: {
    statement:
      "Running `add-mcp <source> -n <name> -a <agent> -y`, `add-mcp list -a <agent>`, and `add-mcp remove <name> -a <agent> -y` succeeds with exit 0, preserves colons in --header values and '=' in --env values, keeps unrelated top-level config keys and sibling servers, and rejects unknown agent names with non-zero exit.",
    authority: "README.md CLI reference and tests/e2e/cli.test.ts.",
    limits: "Project scope for cursor, claude-code, and vscode.",
  },
  histories: {
    arbitrary: fc.record<CliRoundTripHistory>({
      agent: fc.constantFrom(
        "cursor" as const,
        "claude-code" as const,
        "vscode" as const,
      ),
      remote: fc.boolean(),
      serverName: fc.constantFrom("alpha-srv", "my-srv", "analytics"),
    }),
    runs: 6,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(C1_STATES),
    measured: [],
    constructed: [
      {
        name: "remote add with colon header on cursor",
        enters: [C1_STATES.remoteHeaderColon, C1_STATES.invalidAgentRejected],
        build: () => ({
          agent: "cursor",
          remote: true,
          serverName: "alpha-srv",
        }),
      },
      {
        name: "stdio add with equals env on claude-code",
        enters: [C1_STATES.stdioEnvEquals, C1_STATES.invalidAgentRejected],
        build: () => ({
          agent: "claude-code",
          remote: false,
          serverName: "my-srv",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    addCode: 0,
    listCode: 0,
    listHasServer: true,
    valuePreserved: true,
    removeCode: 0,
    afterRemoveEmpty: true,
    invalidAgentNonZero: true,
    keepServerIntact: true,
    unrelatedKeyKept: true,
    agent: h.agent,
  }),
  reached: (h) => [
    h.remote ? C1_STATES.remoteHeaderColon : C1_STATES.stdioEnvEquals,
    C1_STATES.invalidAgentRejected,
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cli-c1-"));
    try {
      const configPath =
        plan.agent === "cursor"
          ? join(cwd, ".cursor", "mcp.json")
          : plan.agent === "vscode"
            ? join(cwd, ".vscode", "mcp.json")
            : join(cwd, ".mcp.json");
      if (plan.agent === "cursor") {
        mkdirSync(join(cwd, ".cursor"), { recursive: true });
      } else if (plan.agent === "vscode") {
        mkdirSync(join(cwd, ".vscode"), { recursive: true });
      }
      const configKey = plan.agent === "vscode" ? "servers" : "mcpServers";
      writeFileSync(
        configPath,
        JSON.stringify(
          { unrelatedKey: "preserve-me", [configKey]: {} },
          null,
          2,
        ),
      );

      upsertServer(
        plan.agent,
        "keep-sibling",
        { type: "http", url: "https://keep.example/mcp" },
        { local: true, cwd },
      );

      const addArgs = plan.remote
        ? [
            "https://example.test/mcp",
            "-n",
            plan.serverName,
            "-a",
            plan.agent,
            "--header",
            "X-Endpoint: https://example.test:8443/v1",
            "-y",
          ]
        : [
            "npx -y @oracle/mcp",
            "-n",
            plan.serverName,
            "-a",
            plan.agent,
            "--env",
            "API_CONFIG=mode=strict&region=us",
            "-y",
          ];

      const addRes = runCli(addArgs, cwd);
      const listRes = runCli(["list", "-a", plan.agent], cwd);
      const listedMid = await listInstalledServers({
        agents: [plan.agent],
        cwd,
      });
      const addedEntry = listedMid[0]?.servers.find(
        (s) => s.serverName === plan.serverName,
      );
      const keepMid = listedMid[0]?.servers.find(
        (s) => s.serverName === "keep-sibling",
      );
      const cfg = (addedEntry?.config ?? {}) as Record<string, unknown>;
      const valuePreserved = plan.remote
        ? (cfg.headers as Record<string, string> | undefined)?.[
            "X-Endpoint"
          ] === "https://example.test:8443/v1"
        : (cfg.env as Record<string, string> | undefined)?.API_CONFIG ===
          "mode=strict&region=us";

      const rmRes = runCli(
        ["remove", plan.serverName, "-a", plan.agent, "-y"],
        cwd,
      );
      const listedAfter = await listInstalledServers({
        agents: [plan.agent],
        cwd,
      });
      const namesAfter = (listedAfter[0]?.servers ?? []).map(
        (s) => s.serverName,
      );
      const keepAfter = listedAfter[0]?.servers.find(
        (s) => s.serverName === "keep-sibling",
      );
      const rawAfter = JSON.parse(readFileSync(configPath, "utf-8")) as Record<
        string,
        unknown
      >;
      const badAgent = runCli(["list", "-a", "not-a-real-agent"], cwd);

      observe("cli", {
        addCode: addRes.code,
        listCode: listRes.code,
        listHasServer: listRes.output.includes(plan.serverName),
        valuePreserved,
        removeCode: rmRes.code,
        afterRemoveEmpty: !namesAfter.includes(plan.serverName),
        invalidAgentNonZero: badAgent.code !== 0,
        keepServerIntact:
          (keepMid?.config as Record<string, unknown> | undefined)?.url ===
            "https://keep.example/mcp" &&
          (keepAfter?.config as Record<string, unknown> | undefined)?.url ===
            "https://keep.example/mcp",
        unrelatedKeyKept: rawAfter.unrelatedKey === "preserve-me",
        agent: plan.agent,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "cli")?.value;
    return (
      differs(
        "CLI round-trip",
        "C1 CLI add/list/remove",
        actual,
        expected,
        "CLI round-trip failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "header value truncated at second colon",
      law: "C1 CLI add/list/remove",
      history: { constructed: "remote add with colon header on cursor" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cli"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  valuePreserved: false,
                },
              }
            : o,
        ),
    },
    {
      name: "sibling server URL altered while name remains",
      law: "C1 CLI add/list/remove",
      history: { constructed: "remote add with colon header on cursor" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cli"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  keepServerIntact: false,
                },
              }
            : o,
        ),
    },
  ],
});

interface SyncHistory {
  readonly agentA: "cursor" | "claude-code";
  readonly agentB: "vscode" | "grok-build";
  readonly includeHeader: boolean;
}

const C2_STATES = {
  jsonToJson: "sync between two JSON agents",
  jsonToToml: "sync between JSON and TOML agents",
  withHeaders: "sync preserves headers",
} as const;

oracleProperty({
  id: "C2 CLI sync converges compatible agents and is idempotent",
  owns: ["src/index.ts#runSyncCommand", "src/index.ts#buildSyncGroups"],
  law: {
    statement:
      "Running `add-mcp sync -y` across compatible agents converges them to the union of distinct servers, preserves synced headers and unrelated config keys, and running `add-mcp sync -y` a second time makes zero changes with zero conflicts.",
    authority: "README.md sync command and tests/e2e/cli.test.ts.",
    limits:
      "Uses Cursor/Claude Code/VS Code/Grok Build with distinct non-colliding server names; excludes rename collisions (#153) and empty-object vs undefined false conflicts (#154).",
  },
  histories: {
    arbitrary: fc.record<SyncHistory>({
      agentA: fc.constantFrom("cursor" as const, "claude-code" as const),
      agentB: fc.constantFrom("vscode" as const, "grok-build" as const),
      includeHeader: fc.boolean(),
    }),
    runs: 4,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(C2_STATES),
    measured: [],
    constructed: [
      {
        name: "cursor and vscode sync with headers",
        enters: [C2_STATES.jsonToJson, C2_STATES.withHeaders],
        build: () => ({
          agentA: "cursor",
          agentB: "vscode",
          includeHeader: true,
        }),
      },
      {
        name: "claude-code and grok-build JSON-to-TOML sync",
        enters: [C2_STATES.jsonToToml],
        build: () => ({
          agentA: "claude-code",
          agentB: "grok-build",
          includeHeader: false,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: () => ({
    sync1Code: 0,
    sync2Code: 0,
    afterSync1AgentAIds: ["@oracle/local-b", "https://alpha.oracle.test/mcp"],
    afterSync1AgentBIds: ["@oracle/local-b", "https://alpha.oracle.test/mcp"],
    secondRunAlreadyInSync: true,
    noConflictsOnSecondRun: true,
    secondRunFilesUnchanged: true,
    agentAIds: ["@oracle/local-b", "https://alpha.oracle.test/mcp"],
    agentBIds: ["@oracle/local-b", "https://alpha.oracle.test/mcp"],
    headersSyncedToB: true,
    unrelatedKeyKept: true,
  }),
  reached: (h) => [
    h.agentB === "grok-build" ? C2_STATES.jsonToToml : C2_STATES.jsonToJson,
    ...(h.includeHeader ? [C2_STATES.withHeaders] : []),
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cli-sync-"));
    try {
      if (plan.agentA === "cursor") {
        mkdirSync(join(cwd, ".cursor"), { recursive: true });
        writeFileSync(
          join(cwd, ".cursor", "mcp.json"),
          JSON.stringify({ unrelated: "keep-me", mcpServers: {} }, null, 2),
        );
      } else {
        writeFileSync(
          join(cwd, ".mcp.json"),
          JSON.stringify({ unrelated: "keep-me", mcpServers: {} }, null, 2),
        );
      }

      upsertServer(
        plan.agentA,
        "alpha",
        {
          type: "http",
          url: "https://alpha.oracle.test/mcp",
          ...(plan.includeHeader ? { headers: { "X-Team": "devrel" } } : {}),
        },
        { local: true, cwd },
      );
      upsertServer(
        plan.agentB,
        "beta",
        { command: "npx", args: ["-y", "@oracle/local-b"] },
        { local: true, cwd },
      );

      const agentAPath =
        plan.agentA === "cursor"
          ? join(cwd, ".cursor", "mcp.json")
          : join(cwd, ".mcp.json");
      const agentBPath =
        plan.agentB === "vscode"
          ? join(cwd, ".vscode", "mcp.json")
          : join(cwd, ".grok", "config.toml");

      const s1 = runCli(["sync", "-y"], cwd);
      const listedAfterSync1 = await listInstalledServers({
        agents: [plan.agentA, plan.agentB],
        cwd,
      });
      const idsFrom = (
        res: Awaited<ReturnType<typeof listInstalledServers>>,
        agent: string,
      ) =>
        (res.find((a) => a.agentType === agent)?.servers ?? [])
          .map((s) => s.identity)
          .sort();
      const rawABeforeSecond = readFileSync(agentAPath, "utf-8");
      const rawBBeforeSecond = readFileSync(agentBPath, "utf-8");

      const s2 = runCli(["sync", "-y"], cwd);
      const rawAAfterSecond = readFileSync(agentAPath, "utf-8");
      const rawBAfterSecond = readFileSync(agentBPath, "utf-8");

      const listed = await listInstalledServers({
        agents: [plan.agentA, plan.agentB],
        cwd,
      });

      const agentBAlpha = (
        listed.find((a) => a.agentType === plan.agentB)?.servers ?? []
      ).find((s) => s.serverName === "alpha");
      const headersSyncedToB = plan.includeHeader
        ? JSON.stringify(agentBAlpha?.config ?? {}).includes(
            '"X-Team":"devrel"',
          )
        : true;

      const rawA = JSON.parse(rawAAfterSecond) as Record<string, unknown>;

      observe("sync", {
        sync1Code: s1.code,
        sync2Code: s2.code,
        afterSync1AgentAIds: idsFrom(listedAfterSync1, plan.agentA),
        afterSync1AgentBIds: idsFrom(listedAfterSync1, plan.agentB),
        secondRunAlreadyInSync: s2.output.includes(
          "All servers are already in sync",
        ),
        noConflictsOnSecondRun: !s2.output.includes("Skipped (conflicts)"),
        secondRunFilesUnchanged:
          rawAAfterSecond === rawABeforeSecond &&
          rawBAfterSecond === rawBBeforeSecond,
        agentAIds: idsFrom(listed, plan.agentA),
        agentBIds: idsFrom(listed, plan.agentB),
        headersSyncedToB,
        unrelatedKeyKept: rawA.unrelated === "keep-me",
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "sync")?.value;
    return (
      differs(
        "CLI sync",
        "C2 CLI sync convergence and idempotency",
        actual,
        expected,
        "CLI sync did not converge idempotently",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "second sync reports false conflict",
      law: "C2 CLI sync convergence and idempotency",
      history: { constructed: "cursor and vscode sync with headers" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sync"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  noConflictsOnSecondRun: false,
                },
              }
            : o,
        ),
    },
    {
      name: "first sync converges only one direction",
      law: "C2 CLI sync convergence and idempotency",
      history: { constructed: "cursor and vscode sync with headers" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "sync"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  afterSync1AgentBIds: ["@oracle/local-b"],
                },
              }
            : o,
        ),
    },
  ],
});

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

function runCliWithHome(
  args: ReadonlyArray<string>,
  cwd: string,
  homeDir: string,
): { code: number; output: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    CODEX_HOME: join(homeDir, ".codex"),
    NO_COLOR: "1",
  };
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
    delete env[key];
  }
  try {
    const stdout = execFileSync(
      TSX_BIN,
      ["--import", SANDBOX_PRELOAD, CLI_ENTRY, ...args],
      { cwd, env, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"] },
    );
    return { code: 0, output: stdout };
  } catch (err) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      code: e.status ?? 1,
      output: `${e.stdout ?? ""}${e.stderr ?? ""}`,
    };
  }
}

type TransportCliMode = "add-empty-home" | "add-detected" | "sync-global";

interface CliTransportHistory {
  readonly mode: TransportCliMode;
}

const C3_STATES = {
  addEmptyHome: "add <url> -g -y with no detected agents skips Claude Desktop",
  addDetected:
    "add <url> -g -y with Cursor and Claude Desktop skips Claude Desktop",
  syncGlobal:
    "sync -g -y skips remote server for Claude Desktop and syncs stdio to Cursor",
} as const;

oracleProperty({
  id: "C3 CLI global add -y and sync -g -y enforce agent transport support",
  owns: ["src/index.ts#main", "src/index.ts#runSyncCommand"],
  law: {
    statement:
      "Running `add-mcp <url> -g -y` (both with no detected agents and with Cursor + Claude Desktop detected) exits 0, warns that Claude Desktop is skipped, writes the remote server to Cursor, and leaves claude_desktop_config.json absent; running `add-mcp sync -g -y` with a remote server in Cursor and a stdio server in Claude Desktop exits 0, lists Claude Desktop under Skipped (unsupported transport), keeps claude_desktop_config.json byte-identical, and syncs the stdio server into Cursor.",
    authority: "tests/e2e/cli.test.ts and src/index.ts (issue #155).",
    limits: "Exercises global scope in an isolated temp HOME.",
  },
  histories: {
    arbitrary: fc.record<CliTransportHistory>({
      mode: fc.constantFrom("add-empty-home", "add-detected", "sync-global"),
    }),
    runs: 3,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(C3_STATES),
    measured: [],
    constructed: [
      {
        name: "add remote -g -y with empty home skips claude-desktop",
        enters: [C3_STATES.addEmptyHome],
        build: () => ({ mode: "add-empty-home" }),
      },
      {
        name: "add remote -g -y with detected cursor and claude-desktop skips claude-desktop",
        enters: [C3_STATES.addDetected],
        build: () => ({ mode: "add-detected" }),
      },
      {
        name: "sync -g -y skips remote for claude-desktop and syncs stdio to cursor",
        enters: [C3_STATES.syncGlobal],
        build: () => ({ mode: "sync-global" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    code: 0,
    skippedDesktopMentioned: true,
    desktopProtected: true,
    cursorUpdated: true,
    mode: h.mode,
  }),
  reached: (h) => [
    h.mode === "add-empty-home"
      ? C3_STATES.addEmptyHome
      : h.mode === "add-detected"
        ? C3_STATES.addDetected
        : C3_STATES.syncGlobal,
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "oracle-cli-c3-cwd-"));
    const home = mkdtempSync(join(tmpdir(), "oracle-cli-c3-home-"));
    const desktopPath = claudeDesktopConfigPath(home);
    const cursorPath = join(home, ".cursor", "mcp.json");
    try {
      if (plan.mode === "add-empty-home" || plan.mode === "add-detected") {
        if (plan.mode === "add-detected") {
          mkdirSync(join(home, ".cursor"), { recursive: true });
          mkdirSync(dirname(desktopPath), { recursive: true });
        }
        const res = runCliWithHome(
          ["https://mcp.neon.tech/mcp", "-g", "-y", "--name", "neon"],
          cwd,
          home,
        );
        const cursorUpdated =
          existsSync(cursorPath) &&
          (
            JSON.parse(readFileSync(cursorPath, "utf-8")) as {
              mcpServers?: { neon?: { url?: string } };
            }
          ).mcpServers?.neon?.url === "https://mcp.neon.tech/mcp";
        observe("transportCli", {
          code: res.code,
          skippedDesktopMentioned:
            res.output.includes("Skipping agents") &&
            res.output.includes("Claude Desktop"),
          desktopProtected: !existsSync(desktopPath),
          cursorUpdated,
          mode: plan.mode,
        });
      } else {
        mkdirSync(join(home, ".cursor"), { recursive: true });
        writeFileSync(
          cursorPath,
          JSON.stringify({
            mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
          }),
          "utf-8",
        );
        mkdirSync(dirname(desktopPath), { recursive: true });
        const desktopOriginal = JSON.stringify({
          mcpServers: {
            pg: { command: "npx", args: ["-y", "mcp-server-postgres"] },
          },
        });
        writeFileSync(desktopPath, desktopOriginal, "utf-8");
        const res = runCliWithHome(["sync", "-g", "-y"], cwd, home);
        const cursorServers = Object.keys(
          (
            JSON.parse(readFileSync(cursorPath, "utf-8")) as {
              mcpServers?: Record<string, unknown>;
            }
          ).mcpServers ?? {},
        ).sort();
        observe("transportCli", {
          code: res.code,
          skippedDesktopMentioned:
            res.output.includes("Skipped (unsupported transport)") &&
            res.output.includes("Claude Desktop"),
          desktopProtected:
            readFileSync(desktopPath, "utf-8") === desktopOriginal,
          cursorUpdated:
            cursorServers.length === 2 &&
            cursorServers[0] === "neon" &&
            cursorServers[1] === "pg",
          mode: plan.mode,
        });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "transportCli")?.value;
    return (
      differs(
        "CLI transport enforcement",
        "C3 CLI global add -y and sync -g -y transport enforcement",
        actual,
        expected,
        "CLI transport enforcement disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "add -g -y fails instead of skipping claude-desktop",
      law: "C3 CLI global add -y and sync -g -y transport enforcement",
      history: {
        constructed: "add remote -g -y with empty home skips claude-desktop",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "transportCli"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  code: 1,
                  cursorUpdated: false,
                },
              }
            : o,
        ),
    },
    {
      name: "sync -g -y writes remote server into claude-desktop",
      law: "C3 CLI global add -y and sync -g -y transport enforcement",
      history: {
        constructed:
          "sync -g -y skips remote for claude-desktop and syncs stdio to cursor",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "transportCli"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  desktopProtected: false,
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// C4: -a flag ordering, prototype agent rejection, and quoted/path command targets

type C4Mode =
  | "remove-agent-before-name"
  | "prototype-agent-rejected"
  | "quoted-and-path-commands"
  | "unterminated-quote";

interface C4History {
  readonly mode: C4Mode;
  readonly protoAgent: "constructor" | "toString" | "valueOf";
}

const C4_STATES = {
  removeOrder: "remove -a <agent> <name> -y targets only that agent",
  prototypeRejected: "Object.prototype agent name exits 1 with Invalid agents",
  quotedAndPath:
    "quoted args and path+flag targets split into command and args",
  unterminatedRejected: "unterminated quote exits 1 before writing config",
} as const;

oracleProperty({
  id: "C4 CLI -a flag ordering, prototype agent rejection, and command target splitting",
  owns: [
    "src/index.ts#extractSubcommandOptionsFromArgv",
    "src/index.ts#resolveAgentType",
    "src/index.ts#main",
  ],
  law: {
    statement:
      "CLI `remove -a cursor <name> -y` consumes one agent per -a and removes <name> from Cursor while keeping Claude Code intact; `-a constructor` and `list -a toString` exit 1 with `Invalid agents` and no TypeError; quoted and path-with-flags command targets write split command and args; and unterminated quotes exit 1 before creating any config file.",
    authority: "tests/e2e/cli.test.ts and src/index.ts (issue #160).",
    limits: "Project scope for cursor and claude-code.",
  },
  histories: {
    arbitrary: fc.record<C4History>({
      mode: fc.constantFrom(
        "remove-agent-before-name",
        "prototype-agent-rejected",
        "quoted-and-path-commands",
        "unterminated-quote",
      ),
      protoAgent: fc.constantFrom("constructor", "toString", "valueOf"),
    }),
    runs: 8,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(C4_STATES),
    measured: [],
    constructed: [
      {
        name: "remove -a cursor neon -y leaves claude-code intact",
        enters: [C4_STATES.removeOrder],
        build: () => ({
          mode: "remove-agent-before-name",
          protoAgent: "constructor",
        }),
      },
      {
        name: "-a constructor exits 1 with Invalid agents",
        enters: [C4_STATES.prototypeRejected],
        build: () => ({
          mode: "prototype-agent-rejected",
          protoAgent: "constructor",
        }),
      },
      {
        name: "quoted args and path+flag targets write split command/args",
        enters: [C4_STATES.quotedAndPath],
        build: () => ({
          mode: "quoted-and-path-commands",
          protoAgent: "constructor",
        }),
      },
      {
        name: "unterminated quote exits 1 without writing config",
        enters: [C4_STATES.unterminatedRejected],
        build: () => ({
          mode: "unterminated-quote",
          protoAgent: "constructor",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    switch (h.mode) {
      case "remove-agent-before-name":
        return {
          code: 0,
          cursorRemoved: true,
          claudeKept: true,
        };
      case "prototype-agent-rejected":
        return {
          addCode: 1,
          addHasInvalid: true,
          addNoTypeError: true,
          listCode: 1,
          listHasInvalid: true,
          listNoUndefined: true,
        };
      case "quoted-and-path-commands":
        return {
          quotedCode: 0,
          quotedServer: {
            command: "npx",
            args: ["-y", "@neon/mcp", "--label", "a b"],
          },
          pathCode: 0,
          pathServer: {
            command: "/usr/local/bin/my-server",
            args: ["--flag"],
          },
        };
      case "unterminated-quote":
        return {
          code: 1,
          hasUnterminated: true,
          noStack: true,
          fileCreated: false,
        };
    }
  },
  reached: (h) => {
    switch (h.mode) {
      case "remove-agent-before-name":
        return [C4_STATES.removeOrder];
      case "prototype-agent-rejected":
        return [C4_STATES.prototypeRejected];
      case "quoted-and-path-commands":
        return [C4_STATES.quotedAndPath];
      case "unterminated-quote":
        return [C4_STATES.unterminatedRejected];
    }
  },
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cli-c4-"));
    try {
      if (plan.mode === "remove-agent-before-name") {
        const cursorPath = join(cwd, ".cursor", "mcp.json");
        mkdirSync(dirname(cursorPath), { recursive: true });
        writeFileSync(
          cursorPath,
          JSON.stringify({
            mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
          }),
        );
        const claudePath = join(cwd, ".mcp.json");
        writeFileSync(
          claudePath,
          JSON.stringify({
            mcpServers: { neon: { url: "https://mcp.neon.tech/mcp" } },
          }),
        );
        const res = runCli(["remove", "-a", "cursor", "neon", "-y"], cwd);
        const cursorCfg = JSON.parse(readFileSync(cursorPath, "utf-8")) as {
          mcpServers?: Record<string, unknown>;
        };
        const claudeCfg = JSON.parse(readFileSync(claudePath, "utf-8")) as {
          mcpServers?: Record<string, unknown>;
        };
        observe("c4", {
          code: res.code,
          cursorRemoved: cursorCfg.mcpServers?.neon === undefined,
          claudeKept: claudeCfg.mcpServers?.neon !== undefined,
        });
      } else if (plan.mode === "prototype-agent-rejected") {
        const addRes = runCli(
          ["https://mcp.example.com/mcp", "-a", plan.protoAgent, "-y"],
          cwd,
        );
        const listRes = runCli(["list", "-a", plan.protoAgent], cwd);
        observe("c4", {
          addCode: addRes.code,
          addHasInvalid: addRes.output.includes(
            `Invalid agents: ${plan.protoAgent}`,
          ),
          addNoTypeError: !addRes.output.includes("TypeError"),
          listCode: listRes.code,
          listHasInvalid: listRes.output.includes(
            `Invalid agents: ${plan.protoAgent}`,
          ),
          listNoUndefined: !listRes.output.includes("undefined"),
        });
      } else if (plan.mode === "quoted-and-path-commands") {
        const quotedRes = runCli(
          [
            'npx -y @neon/mcp --label "a b"',
            "-a",
            "cursor",
            "-y",
            "--name",
            "neon",
          ],
          cwd,
        );
        const pathRes = runCli(
          ["/usr/local/bin/my-server --flag", "-a", "cursor", "-y"],
          cwd,
        );
        const cfg = JSON.parse(
          readFileSync(join(cwd, ".cursor", "mcp.json"), "utf-8"),
        ) as { mcpServers: Record<string, unknown> };
        observe("c4", {
          quotedCode: quotedRes.code,
          quotedServer: cfg.mcpServers.neon,
          pathCode: pathRes.code,
          pathServer: cfg.mcpServers["my-server"],
        });
      } else {
        const res = runCli(
          ["npx -y pkg --name 'O Brien", "-a", "cursor", "-y"],
          cwd,
        );
        observe("c4", {
          code: res.code,
          hasUnterminated: res.output.includes(
            "Unterminated ' quote in command",
          ),
          noStack: !/at parseSource|Error:/.test(res.output),
          fileCreated: existsSync(join(cwd, ".cursor", "mcp.json")),
        });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "c4")?.value;
    return (
      differs(
        "cli parsing",
        "C4 CLI -a flag ordering, prototype agent rejection, and command splitting",
        actual,
        expected,
        "CLI option or command target parsing disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "remove -a cursor neon swallows neon as invalid agent",
      law: "C4 CLI -a flag ordering, prototype agent rejection, and command splitting",
      history: {
        constructed: "remove -a cursor neon -y leaves claude-code intact",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "c4"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  code: 1,
                  cursorRemoved: false,
                },
              }
            : o,
        ),
    },
    {
      name: "-a constructor crashes with TypeError",
      law: "C4 CLI -a flag ordering, prototype agent rejection, and command splitting",
      history: {
        constructed: "-a constructor exits 1 with Invalid agents",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "c4"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  addHasInvalid: false,
                  addNoTypeError: false,
                },
              }
            : o,
        ),
    },
  ],
});
