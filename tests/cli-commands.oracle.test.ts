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

Limits. Excludes known bugs tracked in GitHub issues:
- #153: `sync` rename collisions and reused `oldName` deletions.
- #154: `sync` false conflicts between agents emitting `{}` vs `undefined`
  (Zed, Goose, OpenCode).
- #155: `sync -g` remote writes to `claude-desktop` and `add <url> -g -y`
  with no detected global agents.
- #160: `remove -a <agent> <name>` flag ordering and `-a constructor` crash.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    limits:
      "Places server name before -a in remove (see issue #160) and excludes prototype agent names.",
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
