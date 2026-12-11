/*
This oracle owns round-trip server management across all supported agents in
`src/agents.ts`, `src/installer.ts`, `src/reader.ts`, and `src/lib.ts`.

Laws:
- A1, all supported agents round-trip upsert -> list -> identity -> update -> remove.
  For every agent in `getAgentTypes()` and every transport in
  `agent.supportedTransports`, installing two servers, reading them back via
  `listInstalledServers`, updating one, and removing it twice preserves the
  sibling server and extra headers/env values, computes the canonical `identity`,
  and returns `removed: true` on the first remove and `removed: false` on the
  second.
- A2, GitHub Copilot CLI preserves bare-root and `mcpServers` project config
  layouts without losing existing server configs and rewrites JSONC to strict
  JSON.
- A3, Claude Code `autoApproveTools` merges permissions into
  `.claude/settings.local.json` idempotently while keeping unrelated settings.

Limits. Excludes known bugs tracked in GitHub issues:
- #155: `upsertServer("claude-desktop", remote)` transport enforcement.
- #158: UTF-8 BOM and `}` on Copilot CLI.
- #159: `claude-code` global round-trip without `~/.claude/`, Goose `builtin`
  extensions, Claude Code non-object settings file overwrite.
`fx` rejects literal `Authorization` headers by design, so non-Authorization
headers are generated for remote header checks.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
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
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  agents,
  getAgentTypes,
  listInstalledServers,
  removeServer,
  upsertServer,
  type AgentType,
  type McpServerConfig,
} from "../src/lib.js";
import { getConfigPath } from "../src/installer.js";

const ALL_AGENT_TYPES = getAgentTypes();

interface RoundTripHistory {
  readonly agentType: AgentType;
  readonly transport: "stdio" | "http" | "sse";
  readonly withExtra: boolean;
  readonly serverA: string;
  readonly serverB: string;
}

const RT_STATES = {
  stdio: "stdio round-trip",
  http: "http round-trip",
  sse: "sse round-trip",
  localAgent: "project-capable agent",
  globalOnlyAgent: "global-only agent",
  withExtra: "with headers or env",
} as const;

const ALL_RT_STATES: ReadonlyArray<string> = [
  ...Object.values(RT_STATES),
  ...ALL_AGENT_TYPES.map((a) => `agent ${a}`),
];

function buildConfig(
  transport: "stdio" | "http" | "sse",
  variant: "a" | "b" | "updated",
  withExtra: boolean,
): { config: McpServerConfig; expectedIdentity: string } {
  if (transport === "stdio") {
    const pkg =
      variant === "a"
        ? "@oracle/server-a"
        : variant === "b"
          ? "@oracle/server-b"
          : "@oracle/server-updated";
    return {
      config: {
        command: "npx",
        args: ["-y", pkg],
        ...(withExtra ? { env: { ORACLE_KEY: `val-${variant}` } } : {}),
      },
      expectedIdentity: pkg,
    };
  }
  const url =
    variant === "a"
      ? "https://alpha.oracle.test/mcp"
      : variant === "b"
        ? "https://beta.oracle.test/mcp"
        : "https://updated.oracle.test/mcp";
  return {
    config: {
      type: transport,
      url,
      ...(withExtra ? { headers: { "X-Oracle-Key": `val-${variant}` } } : {}),
    },
    expectedIdentity: url,
  };
}

const rtArbitrary = fc.record<RoundTripHistory>({
  agentType: fc.constantFrom(...ALL_AGENT_TYPES),
  transport: fc.constantFrom("stdio" as const, "http" as const, "sse" as const),
  withExtra: fc.boolean(),
  serverA: fc.constantFrom("alpha", "srv-a", "neon"),
  serverB: fc.constantFrom("beta", "srv-b", "github"),
});

function resolveRt(h: RoundTripHistory) {
  const agent = agents[h.agentType];
  const transport: "stdio" | "http" | "sse" =
    agent.supportedTransports.includes(h.transport) ? h.transport : "stdio";
  const serverB = h.serverB === h.serverA ? `${h.serverB}-2` : h.serverB;
  const useLocal = Boolean(agent.localConfigPath);
  return {
    agentType: h.agentType,
    transport,
    useLocal,
    withExtra: h.withExtra,
    serverA: h.serverA,
    serverB,
    a: buildConfig(transport, "a", h.withExtra),
    b: buildConfig(transport, "b", h.withExtra),
    aUpdated: buildConfig(transport, "updated", h.withExtra),
  };
}

type RtPlan = ReturnType<typeof resolveRt>;

const RT_CONSTRUCTED: ReadonlyArray<ConstructedHistory<RoundTripHistory>> =
  ALL_AGENT_TYPES.map((agentType, index) => {
    const agent = agents[agentType];
    const transport =
      agent.supportedTransports[index % agent.supportedTransports.length] ??
      "stdio";
    const withExtra = index % 2 === 0;
    const transportState =
      transport === "stdio"
        ? RT_STATES.stdio
        : transport === "http"
          ? RT_STATES.http
          : RT_STATES.sse;
    const scopeState = agent.localConfigPath
      ? RT_STATES.localAgent
      : RT_STATES.globalOnlyAgent;
    return {
      name: `${agentType} round-trip`,
      enters: [
        `agent ${agentType}`,
        transportState,
        scopeState,
        ...(withExtra ? [RT_STATES.withExtra] : []),
      ],
      build: (base) => ({
        ...base,
        agentType,
        transport,
        withExtra,
      }),
    };
  });

const TIMEOUT = 30_000;

oracleProperty({
  id: "A1 all supported agents round-trip upsert, list, identity, update, and remove",
  owns: [
    "src/agents.ts#getAgentTypes",
    "src/installer.ts#installServerForAgent",
    "src/reader.ts#readServersForAgent",
    "src/reader.ts#extractServerIdentity",
    "src/lib.ts#upsertServer",
    "src/lib.ts#removeServer",
  ],
  law: {
    statement:
      "For every supported agent and every transport in its supportedTransports, upserting two servers, updating one, and removing it twice succeeds, preserves the sibling server and extra headers/env values, computes canonical identities via extractServerIdentity, and returns removed: true then removed: false.",
    authority:
      "README.md agent table and web/content/docs/03-sdk/01-reference.mdx SDK contract across all supported agents.",
    limits:
      "Uses project scope for project-capable agents and global scope for global-only agents. Excludes literal Authorization headers (rejected by fx by design) and known issues #155/#158/#159.",
  },
  histories: {
    arbitrary: rtArbitrary,
    runs: 30,
    fixedSeeds: [20261210],
    bases: 1,
    states: ALL_RT_STATES,
    measured: [],
    constructed: RT_CONSTRUCTED,
  },
  resolve: resolveRt,
  model: (plan) => ({
    afterAdd: (
      [
        [plan.serverA, plan.a.expectedIdentity],
        [plan.serverB, plan.b.expectedIdentity],
      ] as Array<readonly [string, string]>
    ).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    afterUpdate: (
      [
        [plan.serverA, plan.aUpdated.expectedIdentity],
        [plan.serverB, plan.b.expectedIdentity],
      ] as Array<readonly [string, string]>
    ).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    afterRemove: [[plan.serverB, plan.b.expectedIdentity]] as Array<
      readonly [string, string]
    >,
  }),
  reached: (plan: RtPlan) => [
    `agent ${plan.agentType}`,
    plan.transport === "stdio"
      ? RT_STATES.stdio
      : plan.transport === "http"
        ? RT_STATES.http
        : RT_STATES.sse,
    plan.useLocal ? RT_STATES.localAgent : RT_STATES.globalOnlyAgent,
    ...(plan.withExtra ? [RT_STATES.withExtra] : []),
  ],
  driver: async (plan: RtPlan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-all-agents-oracle-"));
    const opts = plan.useLocal
      ? ({ local: true, cwd } as const)
      : ({ local: false } as const);
    const listOpts = plan.useLocal
      ? { agents: [plan.agentType], cwd }
      : { global: true, agents: [plan.agentType] };
    const globalConfigPath = plan.useLocal
      ? null
      : getConfigPath(agents[plan.agentType], { local: false });
    if (globalConfigPath) {
      rmSync(globalConfigPath, { force: true });
    }
    try {
      const upA = upsertServer(
        plan.agentType,
        plan.serverA,
        plan.a.config,
        opts,
      );
      const upB = upsertServer(
        plan.agentType,
        plan.serverB,
        plan.b.config,
        opts,
      );
      const list1 = await listInstalledServers(listOpts);
      const upA2 = upsertServer(
        plan.agentType,
        plan.serverA,
        plan.aUpdated.config,
        opts,
      );
      const list2 = await listInstalledServers(listOpts);
      const rm1 = removeServer(plan.agentType, plan.serverA, opts);
      const rm2 = removeServer(plan.agentType, plan.serverA, opts);
      const list3 = await listInstalledServers(listOpts);

      const pick = (res: Awaited<ReturnType<typeof listInstalledServers>>) =>
        (res[0]?.servers ?? [])
          .filter(
            (s) =>
              s.serverName === plan.serverA || s.serverName === plan.serverB,
          )
          .map((s) => [s.serverName, s.identity] as const)
          .sort((x, y) => (x[0] < y[0] ? -1 : 1));

      const extraPresent = (
        res: Awaited<ReturnType<typeof listInstalledServers>>,
        serverName: string,
        expectedValue: string,
      ) => {
        if (!plan.withExtra) return true;
        const entry = (res[0]?.servers ?? []).find(
          (s) => s.serverName === serverName,
        );
        return JSON.stringify(entry?.config ?? {}).includes(expectedValue);
      };

      observe("lifecycle", {
        upsertsOk: upA.success && upB.success && upA2.success,
        afterAdd: pick(list1),
        afterUpdate: pick(list2),
        extrasOk:
          extraPresent(list1, plan.serverA, "val-a") &&
          extraPresent(list1, plan.serverB, "val-b") &&
          extraPresent(list2, plan.serverA, "val-updated") &&
          extraPresent(list2, plan.serverB, "val-b") &&
          extraPresent(list3, plan.serverB, "val-b"),
        rm1: { success: rm1.success, removed: rm1.removed },
        rm2: { success: rm2.success, removed: rm2.removed },
        afterRemove: pick(list3),
      });
    } finally {
      if (globalConfigPath) {
        rmSync(globalConfigPath, { force: true });
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "lifecycle")?.value;
    return (
      differs(
        "agent round-trip",
        "A1 all supported agents round-trip",
        actual,
        {
          upsertsOk: true,
          afterAdd: expected.afterAdd,
          afterUpdate: expected.afterUpdate,
          extrasOk: true,
          rm1: { success: true, removed: true },
          rm2: { success: true, removed: false },
          afterRemove: expected.afterRemove,
        },
        "agent round-trip lifecycle deviated from contract",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "second remove reports removed: true",
      law: "A1 all supported agents round-trip",
      history: { constructed: "cursor round-trip" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "lifecycle"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  rm2: { success: true, removed: true },
                },
              }
            : o,
        ),
    },
    {
      name: "sibling extras dropped during update or remove",
      law: "A1 all supported agents round-trip",
      history: { constructed: "cursor round-trip" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "lifecycle"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  extrasOk: false,
                },
              }
            : o,
        ),
    },
  ],
});

// A2: Copilot CLI bare-root layout preservation & strict JSON rewrite
interface CopilotHistory {
  readonly bareRoot: boolean;
  readonly hasComment: boolean;
  readonly newName: string;
}

const COPILOT_STATES = {
  bareRoot: "bare root server map layout preserved",
  commented: "JSONC comments stripped to strict JSON",
} as const;

oracleProperty({
  id: "A2 Copilot CLI preserves root layout and produces strict JSON",
  owns: [
    "src/installer.ts#rewriteCopilotCliConfig",
    "src/formats/json.ts#rewriteJsoncAsJson",
  ],
  law: {
    statement:
      "When writing a GitHub Copilot CLI project config (.mcp.json) that starts with a bare root server map or mcpServers map (with or without JSONC comments), upsertServer preserves the existing layout (bare-root stays bare-root without creating mcpServers) and existing server configs, and rewriteCopilotCliConfig leaves strict JSON parseable by JSON.parse.",
    authority:
      "tests/lib.test.ts GitHub Copilot CLI bare-root tests and src/installer.ts#rewriteCopilotCliConfig.",
    limits: "Valid JSON/JSONC without UTF-8 BOM (see issue #158).",
  },
  histories: {
    arbitrary: fc.record<CopilotHistory>({
      bareRoot: fc.boolean(),
      hasComment: fc.boolean(),
      newName: fc.constantFrom("neon", "github", "stripe"),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(COPILOT_STATES),
    measured: [],
    constructed: [
      {
        name: "bare root map with JSONC comment",
        enters: [COPILOT_STATES.bareRoot, COPILOT_STATES.commented],
        build: () => ({ bareRoot: true, hasComment: true, newName: "neon" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    bareRootPreserved: h.bareRoot,
    servers: [
      ["existing", "https://existing.example/mcp"],
      [h.newName, "https://new.example/mcp"],
    ].sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0)),
  }),
  reached: (h) => [
    ...(h.bareRoot ? [COPILOT_STATES.bareRoot] : []),
    ...(h.hasComment ? [COPILOT_STATES.commented] : []),
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-copilot-oracle-"));
    try {
      const mcpPath = join(cwd, ".mcp.json");
      const comment = plan.hasComment ? "// copilot comment\n" : "";
      const body = plan.bareRoot
        ? `${comment}{\n  "existing": { "type": "http", "url": "https://existing.example/mcp" }\n}\n`
        : `${comment}{\n  "mcpServers": {\n    "existing": { "type": "http", "url": "https://existing.example/mcp" }\n  }\n}\n`;
      writeFileSync(mcpPath, body);

      const res = upsertServer(
        "github-copilot-cli",
        plan.newName,
        { type: "http", url: "https://new.example/mcp" },
        { local: true, cwd },
      );

      const raw = readFileSync(mcpPath, "utf-8");
      let strictJsonOk = false;
      let written: Record<string, unknown> | undefined;
      try {
        written = JSON.parse(raw) as Record<string, unknown>;
        strictJsonOk = true;
      } catch {
        strictJsonOk = false;
      }
      const bareRootPreserved =
        written !== undefined && written.mcpServers === undefined;
      const mapObj = (bareRootPreserved ? written : written?.mcpServers) as
        | Record<string, Record<string, unknown>>
        | undefined;
      const servers = Object.entries(mapObj ?? {})
        .map(([k, v]) => [k, String(v?.url ?? "")] as const)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      const listed = await listInstalledServers({
        agents: ["github-copilot-cli"],
        cwd,
      });
      const listedServers = (listed[0]?.servers ?? [])
        .map(
          (s) =>
            [
              s.serverName,
              String((s.config as Record<string, unknown>)?.url ?? ""),
            ] as const,
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      observe("copilot", {
        success: res.success,
        strictJsonOk,
        bareRootPreserved,
        servers,
        listedServers,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "copilot")?.value;
    return (
      differs(
        "copilot strict json",
        "A2 Copilot CLI layout preservation and strict JSON",
        actual,
        {
          success: true,
          strictJsonOk: true,
          bareRootPreserved: expected.bareRootPreserved,
          servers: expected.servers,
          listedServers: expected.servers,
        },
        "Copilot CLI config lost existing server/layout or is not strict JSON",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "existing server URL overwritten",
      law: "A2 Copilot CLI layout preservation and strict JSON",
      history: { constructed: "bare root map with JSONC comment" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "copilot"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  servers: [
                    ["existing", "https://corrupted.example/mcp"],
                    ["neon", "https://new.example/mcp"],
                  ],
                },
              }
            : o,
        ),
    },
    {
      name: "bare root unexpectedly wrapped in mcpServers",
      law: "A2 Copilot CLI layout preservation and strict JSON",
      history: { constructed: "bare root map with JSONC comment" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "copilot"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  bareRootPreserved: false,
                },
              }
            : o,
        ),
    },
  ],
});

// A3: Claude Code autoApproveTools idempotent merge
interface AutoApproveHistory {
  readonly existingSettings: boolean;
  readonly tools: ReadonlyArray<string>;
}

const AA_STATES = {
  fresh: "settings.local.json created",
  merged: "existing settings.local.json preserved and merged",
} as const;

oracleProperty({
  id: "A3 Claude Code autoApproveTools merges permissions idempotently",
  owns: ["src/installer.ts#installServerForAgent"],
  law: {
    statement:
      "Upserting a Claude Code server with autoApproveTools twice merges mcp__<server>__<tool> rules into .claude/settings.local.json without duplicating entries or dropping existing settings keys or existing allow rules.",
    authority: "tests/installer.test.ts Claude Code autoApproveTools tests.",
    limits:
      "Valid JSON object settings files only (non-object settings bug tracked in issue #159).",
  },
  histories: {
    arbitrary: fc.record<AutoApproveHistory>({
      existingSettings: fc.boolean(),
      tools: fc.uniqueArray(fc.constantFrom("query", "describe", "run_sql"), {
        minLength: 1,
        maxLength: 3,
      }),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(AA_STATES),
    measured: [],
    constructed: [
      {
        name: "create fresh settings.local.json",
        enters: [AA_STATES.fresh],
        build: () => ({ existingSettings: false, tools: ["query", "run_sql"] }),
      },
      {
        name: "merge into existing settings.local.json",
        enters: [AA_STATES.merged],
        build: () => ({ existingSettings: true, tools: ["query"] }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    const added = h.tools.map((t) => `mcp__neon__${t}`);
    const allow = (
      h.existingSettings ? ["Bash(git status)", ...added] : added
    ).sort();
    return { allow };
  },
  reached: (h) => [h.existingSettings ? AA_STATES.merged : AA_STATES.fresh],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cc-aa-oracle-"));
    try {
      const settingsPath = join(cwd, ".claude", "settings.local.json");
      if (plan.existingSettings) {
        mkdirSync(join(cwd, ".claude"), { recursive: true });
        writeFileSync(
          settingsPath,
          JSON.stringify(
            {
              theme: "dark",
              permissions: { allow: ["Bash(git status)"] },
            },
            null,
            2,
          ),
        );
      }
      const cfg: McpServerConfig = {
        type: "http",
        url: "https://mcp.neon.tech/mcp",
        autoApproveTools: [...plan.tools],
      };
      const r1 = upsertServer("claude-code", "neon", cfg, { local: true, cwd });
      const r2 = upsertServer("claude-code", "neon", cfg, { local: true, cwd });
      const parsed = existsSync(settingsPath)
        ? (JSON.parse(readFileSync(settingsPath, "utf-8")) as Record<
            string,
            unknown
          >)
        : {};
      const allow = (
        ((parsed.permissions as Record<string, unknown> | undefined)?.allow ??
          []) as Array<string>
      )
        .slice()
        .sort();
      observe("aa", {
        ok: r1.success && r2.success,
        themeKept: plan.existingSettings ? parsed.theme === "dark" : true,
        allow,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "aa")?.value;
    return (
      differs(
        "autoApprove merge",
        "A3 Claude Code autoApproveTools",
        actual,
        { ok: true, themeKept: true, allow: expected.allow },
        "Claude Code autoApproveTools did not merge idempotently",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "duplicate allow entry on second upsert",
      law: "A3 Claude Code autoApproveTools",
      history: { constructed: "merge into existing settings.local.json" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "aa"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  allow: [
                    "Bash(git status)",
                    "mcp__neon__query",
                    "mcp__neon__query",
                  ],
                },
              }
            : o,
        ),
    },
  ],
});
