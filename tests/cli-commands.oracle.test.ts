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
- C2, CLI `sync -y` between two project sides, each holding every server
  under one name, with no rename onto a name another written rename on that
  side vacates, groups servers by URL or package, skips a group whose
  headers, env, or args differ (Zed's `{}` counts as a missing field), renames
  each other group to its shortest name and adds it where it is missing, and
  refuses with exit 1 any rename or addition onto a name that holds a
  different server, except an addition onto the name a rename vacates. A
  second run follows the same rule from the first run's result: after a run
  that skipped nothing it changes nothing, and after a refusal it refuses
  again and writes nothing. The model is a pure step over both sides' server
  maps; the driver compares each run's exit code, listed servers, printed
  collisions and conflicts, and changed files.
- C3, CLI `add <url> -g -y` and `sync -g -y` skip stdio-only Claude Desktop
  without writing `claude_desktop_config.json`, while installing/syncing
  supported servers to Cursor.
- C4, CLI `remove -a <agent> <name> -y` targets only `<agent>` without
  consuming `<name>` as an agent, every `Object.prototype` property name passed
  to `-a` (add and list) exits 1 with `Invalid agents` instead of crashing,
  quoted and path-with-flags command targets split cleanly, and unterminated
  quotes fail before writing.

Limits. C2 draws server names whose lengths differ, so a group never needs
the tie-break between equally short names that README leaves unstated. It
gives each side one name per server, because when an agent holds a server
under two names `planNameClaims` also refuses a rename whose target only a
refused write claims, which CHANGELOG 2.8.0 does not describe. It draws no
rename onto a name another written rename on the same side vacates;
production refuses that rename and writes it on the next run.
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
  type Observation,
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

// ---------------------------------------------------------------------------
// C2: sync between two project sides

type SyncSideAAgent = "cursor" | "claude-code";
type SyncSideBAgent = "vscode" | "grok-build" | "zed";
type SyncReader = SyncSideAAgent | SyncSideBAgent | "github-copilot-cli";
type SyncName = "pg" | "api" | "neon" | "search";
type SyncSource = "alpha" | "beta" | "local-a" | "local-a-bare" | "local-b";
type SyncExtra = "absent" | "empty" | "value";

interface SyncServer {
  readonly name: SyncName;
  readonly source: SyncSource;
  readonly extra: SyncExtra;
}

interface SyncHistory {
  readonly agentA: SyncSideAAgent;
  readonly agentB: SyncSideBAgent;
  readonly serversA: ReadonlyArray<SyncServer>;
  readonly serversB: ReadonlyArray<SyncServer>;
}

// `local-a-bare` runs the same package as `local-a` without `-y`: one
// identity whose args differ between sides.
const SYNC_SOURCES: Record<
  SyncSource,
  { readonly identity: string; readonly args: ReadonlyArray<string> | null }
> = {
  alpha: { identity: "https://alpha.oracle.test/mcp", args: null },
  beta: { identity: "https://beta.oracle.test/mcp", args: null },
  "local-a": { identity: "@oracle/local-a", args: ["-y", "@oracle/local-a"] },
  "local-a-bare": { identity: "@oracle/local-a", args: ["@oracle/local-a"] },
  "local-b": { identity: "@oracle/local-b", args: ["-y", "@oracle/local-b"] },
};

const SYNC_HEADERS = { "X-Team": "devrel" };
const SYNC_ENV = { ORACLE_KEY: "v" };

// `readers` are the agents add-mcp detects from the side's file. README: Copilot
// CLI project installs write `.mcp.json`, which is shared with Claude Code.
const SYNC_SIDES: Record<
  SyncSideAAgent | SyncSideBAgent,
  {
    readonly file: string;
    readonly key: string | null;
    readonly readers: ReadonlyArray<SyncReader>;
  }
> = {
  cursor: { file: ".cursor/mcp.json", key: "mcpServers", readers: ["cursor"] },
  "claude-code": {
    file: ".mcp.json",
    key: "mcpServers",
    readers: ["claude-code", "github-copilot-cli"],
  },
  vscode: { file: ".vscode/mcp.json", key: "servers", readers: ["vscode"] },
  "grok-build": {
    file: ".grok/config.toml",
    key: null,
    readers: ["grok-build"],
  },
  zed: { file: ".zed/settings.json", key: "context_servers", readers: ["zed"] },
};

const SYNC_DISPLAY_NAMES: Record<SyncReader, string> = {
  cursor: "Cursor",
  "claude-code": "Claude Code",
  "github-copilot-cli": "GitHub Copilot CLI",
  vscode: "VS Code",
  "grok-build": "Grok Build",
  zed: "Zed",
};

/**
 * A server as sync compares it. An empty `headers` or `env` object is null on
 * both sides of the check: CHANGELOG 2.8.0 says an empty object and a missing
 * field count as the same, so the oracle does not tell them apart either.
 */
interface SyncServerView {
  readonly identity: string;
  readonly command: string | null;
  readonly args: ReadonlyArray<string> | null;
  readonly headers: Readonly<Record<string, string>> | null;
  readonly env: Readonly<Record<string, string>> | null;
}

type SyncSideState = ReadonlyMap<string, SyncServerView>;
type SyncSides = readonly [SyncSideState, SyncSideState];
type SyncSide = 0 | 1;

function syncServerView(server: SyncServer): SyncServerView {
  const { identity, args } = SYNC_SOURCES[server.source];
  const set = server.extra === "value";
  return args === null
    ? {
        identity,
        command: null,
        args: null,
        headers: set ? SYNC_HEADERS : null,
        env: null,
      }
    : {
        identity,
        command: "npx",
        args,
        headers: null,
        env: set ? SYNC_ENV : null,
      };
}

interface SyncWrite {
  readonly side: SyncSide;
  /** The renamed server's old name; null for an addition. */
  readonly from: string | null;
  readonly to: string;
  readonly server: SyncServerView;
}

interface SyncRun {
  readonly done: ReadonlyArray<SyncWrite>;
  readonly refused: ReadonlyArray<SyncWrite>;
  readonly conflicts: ReadonlyArray<string>;
  readonly after: SyncSides;
}

/**
 * One `sync -y` run, from the documented rules alone. README: servers group by
 * URL or package name, each group takes its shortest name, and a group whose
 * headers, env, or args differ is skipped. CHANGELOG 2.8.0: a rename or
 * addition onto a name that holds a different server is listed under "Skipped
 * (name collisions)" and not written, the rest of the plan runs, and a server
 * added under a renamed server's old name is kept. A rename's target is read
 * as of the start of the run, which holds only while no rename targets a name
 * another written rename leaves (`renamesOntoVacatedName`).
 */
function planSyncRun(sides: SyncSides): SyncRun {
  const groups = new Map<
    string,
    {
      server: SyncServerView;
      entries: Array<{ side: SyncSide; name: string; server: SyncServerView }>;
    }
  >();
  for (const side of [0, 1] as const) {
    for (const [name, server] of sides[side]) {
      const entry = { side, name, server };
      const group = groups.get(server.identity);
      if (group) group.entries.push(entry);
      else groups.set(server.identity, { server, entries: [entry] });
    }
  }

  const conflicts: string[] = [];
  const renames: SyncWrite[] = [];
  const additions: SyncWrite[] = [];
  for (const [identity, { server, entries }] of groups) {
    const fields = JSON.stringify(server);
    if (entries.some((entry) => JSON.stringify(entry.server) !== fields)) {
      conflicts.push(identity);
      continue;
    }
    const to = entries
      .map((entry) => entry.name)
      .reduce((a, b) => (b.length < a.length ? b : a));
    for (const entry of entries) {
      if (entry.name !== to) {
        renames.push({ side: entry.side, from: entry.name, to, server });
      }
    }
    for (const side of [0, 1] as const) {
      if (!entries.some((entry) => entry.side === side)) {
        additions.push({ side, from: null, to, server });
      }
    }
  }

  const holdsOther = (write: SyncWrite): boolean => {
    const held = sides[write.side].get(write.to);
    return held !== undefined && held.identity !== write.server.identity;
  };
  const doneRenames = renames.filter((write) => !holdsOther(write));
  const vacated = (write: SyncWrite): boolean =>
    doneRenames.some(
      (rename) => rename.side === write.side && rename.from === write.to,
    );
  const refusedAdditions = additions.filter(
    (write) => holdsOther(write) && !vacated(write),
  );
  const done = [
    ...doneRenames,
    ...additions.filter((write) => !refusedAdditions.includes(write)),
  ];

  const next = (side: SyncSide): SyncSideState => {
    const servers = new Map(sides[side]);
    for (const write of done) {
      if (write.side === side && write.from !== null)
        servers.delete(write.from);
    }
    for (const write of done) {
      if (write.side === side) servers.set(write.to, write.server);
    }
    return servers;
  };

  return {
    done,
    refused: [...renames.filter(holdsOther), ...refusedAdditions],
    conflicts,
    after: [next(0), next(1)],
  };
}

function simulateSync(h: SyncHistory): readonly [SyncRun, SyncRun] {
  const start = (servers: ReadonlyArray<SyncServer>): SyncSideState =>
    new Map(servers.map((server) => [server.name, syncServerView(server)]));
  const first = planSyncRun([start(h.serversA), start(h.serversB)]);
  return [first, planSyncRun(first.after)];
}

function renamesOntoVacatedName(h: SyncHistory): boolean {
  return simulateSync(h).some((run) => {
    const renames = [...run.done, ...run.refused].filter(
      (write) => write.from !== null,
    );
    return renames.some((write) =>
      run.done.some(
        (other) =>
          other.from !== null &&
          other.side === write.side &&
          other.from === write.to,
      ),
    );
  });
}

function listedSyncServers(servers: SyncSideState) {
  return [...servers]
    .map(([name, server]) => ({ name, ...server }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * What a run shows. The exit code is 1 exactly when a collision was skipped
 * (CHANGELOG 2.8.0); a skipped conflict is a warning (README). Every reader of
 * a side lists that side's servers and reports its collisions. A file changes
 * only when the run writes to it, and "All servers are already in sync" is
 * printed only when there is nothing to write, skip, or refuse.
 */
function expectedSyncRun(h: SyncHistory, run: SyncRun) {
  const sides = [h.agentA, h.agentB] as const;
  const describe = (write: SyncWrite, reader: SyncReader): string =>
    `${SYNC_DISPLAY_NAMES[reader]}: ${write.from === null ? `+ ${write.to}` : `${write.from} → ${write.to}`} (${write.server.identity})`;
  return {
    exitCode: run.refused.length > 0 ? 1 : 0,
    readErrors: [],
    agents: Object.fromEntries(
      ([0, 1] as const)
        .flatMap((side) =>
          SYNC_SIDES[sides[side]].readers.map(
            (reader) => [reader, listedSyncServers(run.after[side])] as const,
          ),
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
    collisions: run.refused
      .flatMap((write) =>
        SYNC_SIDES[sides[write.side]].readers.map((reader) =>
          describe(write, reader),
        ),
      )
      .sort(),
    conflicts: [...run.conflicts].sort(),
    alreadyInSync:
      run.done.length + run.refused.length + run.conflicts.length === 0,
    changedFiles: ([0, 1] as const)
      .filter((side) => run.done.some((write) => write.side === side))
      .map((side) => SYNC_SIDES[sides[side]].file)
      .sort(),
  };
}

function syncServerConfig(server: SyncServer) {
  const { identity, args } = SYNC_SOURCES[server.source];
  const set = server.extra === "value";
  if (args === null) {
    return {
      type: "http" as const,
      url: identity,
      ...(server.extra === "absent"
        ? {}
        : { headers: set ? SYNC_HEADERS : {} }),
    };
  }
  return {
    command: "npx",
    args: [...args],
    ...(server.extra === "absent" ? {} : { env: set ? SYNC_ENV : {} }),
  };
}

function nonEmptyRecord(value: unknown): unknown {
  if (value === undefined) return null;
  return typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
    ? null
    : value;
}

async function listSyncAgents(cwd: string) {
  const listed = await listInstalledServers({ cwd });
  return {
    readErrors: listed
      .filter((agent) => agent.error)
      .map((agent) => `${agent.agentType}: ${agent.error}`),
    agents: Object.fromEntries(
      listed
        .map(
          (agent) =>
            [
              agent.agentType,
              agent.servers
                .map((server) => {
                  const config = server.config;
                  return {
                    name: server.serverName,
                    identity: server.identity,
                    command:
                      typeof config.command === "string"
                        ? config.command
                        : null,
                    args: Array.isArray(config.args) ? config.args : null,
                    headers: nonEmptyRecord(
                      config.headers ?? config.http_headers,
                    ),
                    env: nonEmptyRecord(
                      config.env ?? config.envs ?? config.environment,
                    ),
                  };
                })
                .sort((a, b) => a.name.localeCompare(b.name)),
            ] as const,
        )
        .sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

const SYNC_COLLISION_LINE =
  /(Cursor|Claude Code|GitHub Copilot CLI|VS Code|Grok Build|Zed): (\S+ → \S+|\+ \S+) \(([^)]+)\): /g;
const SYNC_CONFLICT_LINE =
  /([^\s│]+): (?:headers differ|env differs|args differ) between /g;

const C2_STATES = {
  jsonToJson: "sync between two JSON sides",
  jsonToToml: "sync between a JSON side and a TOML side",
  sharedFile: "a side whose .mcp.json Claude Code and Copilot CLI both read",
  headersSynced: "a written server carries a header value",
  renamed: "a rename to the group's shortest name is written",
  renameRefused: "a rename onto a name holding a different server is refused",
  additionRefused:
    "an addition onto a name holding a different server is refused",
  reusedOldName: "an addition is written under the name a rename vacated",
  emptyRecordSide: "Zed receives a server and stores its empty env or headers",
  conflictSkipped: "a group whose headers, env, or args differ is skipped",
  refusalRepeated: "after a run that wrote, the second run repeats a refusal",
  emptySide: "a side starts with no servers",
} as const;

function syncReached(h: SyncHistory): string[] {
  const [first, second] = simulateSync(h);
  const addedOverVacated = first.done.some(
    (write) =>
      write.from === null &&
      first.done.some(
        (rename) => rename.side === write.side && rename.from === write.to,
      ),
  );
  return [
    h.agentB === "grok-build" ? C2_STATES.jsonToToml : C2_STATES.jsonToJson,
    ...(h.agentA === "claude-code" ? [C2_STATES.sharedFile] : []),
    ...([...first.done, ...second.done].some(
      (write) => write.server.headers !== null,
    )
      ? [C2_STATES.headersSynced]
      : []),
    ...(first.done.some((write) => write.from !== null)
      ? [C2_STATES.renamed]
      : []),
    ...(first.refused.some((write) => write.from !== null)
      ? [C2_STATES.renameRefused]
      : []),
    ...(first.refused.some((write) => write.from === null)
      ? [C2_STATES.additionRefused]
      : []),
    ...(addedOverVacated ? [C2_STATES.reusedOldName] : []),
    ...(h.agentB === "zed" && first.done.some((write) => write.side === 1)
      ? [C2_STATES.emptyRecordSide]
      : []),
    ...(first.conflicts.length > 0 ? [C2_STATES.conflictSkipped] : []),
    ...(first.done.length > 0 && second.refused.length > 0
      ? [C2_STATES.refusalRepeated]
      : []),
    ...(h.serversA.length === 0 || h.serversB.length === 0
      ? [C2_STATES.emptySide]
      : []),
  ];
}

const C2_LAW = "C2 CLI sync convergence, collisions, and idempotency";

function corruptSyncRun(
  run: number,
  change: (observed: Record<string, unknown>) => Record<string, unknown>,
) {
  return (trace: ReadonlyArray<Observation>): ReadonlyArray<Observation> =>
    trace.map((o) => {
      if (o.checkpoint !== "sync") return o;
      const value = o.value as { runs: Array<Record<string, unknown>> };
      return {
        checkpoint: o.checkpoint,
        value: {
          ...value,
          runs: value.runs.map((observed, index) =>
            index === run ? change(observed) : observed,
          ),
        },
      };
    });
}

oracleProperty({
  id: "C2 CLI sync converges two sides, refuses name collisions, and reruns to the same rule",
  owns: [
    "src/index.ts#runSyncCommand",
    "src/index.ts#buildSyncGroups",
    "src/index.ts#planNameClaims",
    "src/index.ts#pickCanonicalName",
    "src/index.ts#extractConflictFields",
    "src/index.ts#emptyRecordToNull",
  ],
  law: {
    statement:
      "For every two project sides holding 0–3 servers each, every server under one name per side, and no rename onto a name another written rename on that side vacates, `add-mcp sync -y` groups servers by URL or package name, skips a group whose headers, env, or args differ (an empty object and a missing field count as the same), renames every other group to its shortest name and adds it to the side that lacks it, and lists under `Skipped (name collisions)` without writing any rename or addition onto a name that holds a different server, except an addition onto the name a rename in the same run vacates. It exits 1 exactly when it skipped a collision, keeps unrelated config keys, and changes a side's file exactly when it writes to that side. A second run follows the same rule from the first run's result, so a run that skipped nothing is followed by one that changes nothing and reports already in sync, and a run that skipped a collision is followed by one that skips it again and writes nothing.",
    authority:
      "README.md Sync Command (grouping by URL or package name, shortest name, conflicting headers, env, or args skipped with a warning) and the GitHub Copilot CLI paragraph under the Supported Agents table (`.mcp.json` is shared with Claude Code); CHANGELOG.md 2.8.0 entries for #164 (name collisions) and #167 (empty env and headers); tests/e2e/cli.test.ts sync tests.",
    limits:
      'Project scope, two sides: Cursor or Claude Code (whose `.mcp.json` Copilot CLI also reads) against VS Code, Grok Build, or Zed, each holding 0–3 servers from two URLs and two packages (one also run without `-y`), named from `pg`, `api`, `neon`, and `search`. Those names differ in length, so no group needs a tie-break: README names only the shortest rule, and `pickCanonicalName` breaks ties by frequency, then alphabetically. A side holds each server under one name. When one agent holds a server under two names, `planNameClaims` also refuses a rename onto a name that held no different server, because it counts every planned write, refused ones included: with Cursor `api` and `search` both on https://alpha and VS Code `api` on https://beta, `sync -y` refuses Cursor\'s `search → api` with `another server is also planned as "api"` and exits 1 on every run. CHANGELOG 2.8.0 does not describe that refusal and no decision covers it. A rename onto a name another written rename on the same side vacates is not generated; production refuses it (Cursor `search` and `neon` on alpha and beta, VS Code `neon` and `pg` on alpha and beta: run 1 writes `neon → pg` and refuses `search → neon`, run 2 writes `search → neon`). OpenCode and Kilo Code renames (`relocateOpenCodeServer`), the Copilot `.github/mcp.json` layout guard, transport skips (C3), and global scope are not exercised.',
  },
  histories: {
    arbitrary: (() => {
      const server = fc.record<SyncServer>({
        name: fc.constantFrom<SyncName>("pg", "api", "neon", "search"),
        source: fc.constantFrom<SyncSource>(
          "alpha",
          "beta",
          "local-a",
          "local-a-bare",
          "local-b",
        ),
        extra: fc.oneof(
          { arbitrary: fc.constant<SyncExtra>("absent"), weight: 3 },
          { arbitrary: fc.constant<SyncExtra>("empty"), weight: 3 },
          { arbitrary: fc.constant<SyncExtra>("value"), weight: 1 },
        ),
      });
      const side = fc.uniqueArray(server, {
        maxLength: 3,
        comparator: (a, b) =>
          a.name === b.name ||
          SYNC_SOURCES[a.source].identity === SYNC_SOURCES[b.source].identity,
      });
      return fc
        .record<SyncHistory>({
          agentA: fc.constantFrom<SyncSideAAgent>("cursor", "claude-code"),
          agentB: fc.constantFrom<SyncSideBAgent>(
            "vscode",
            "grok-build",
            "zed",
          ),
          serversA: side,
          serversB: side,
        })
        .filter((h) => !renamesOntoVacatedName(h));
    })(),
    runs: 4,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(C2_STATES),
    measured: [],
    constructed: [
      {
        name: "cursor and vscode sync with headers",
        enters: [C2_STATES.jsonToJson, C2_STATES.headersSynced],
        build: (): SyncHistory => ({
          agentA: "cursor",
          agentB: "vscode",
          serversA: [{ name: "api", source: "alpha", extra: "value" }],
          serversB: [{ name: "neon", source: "local-b", extra: "absent" }],
        }),
      },
      {
        name: "claude-code and grok-build JSON-to-TOML sync",
        enters: [C2_STATES.jsonToToml, C2_STATES.sharedFile],
        build: (): SyncHistory => ({
          agentA: "claude-code",
          agentB: "grok-build",
          serversA: [{ name: "api", source: "alpha", extra: "absent" }],
          serversB: [{ name: "neon", source: "local-b", extra: "value" }],
        }),
      },
      {
        // Claude Code's `neon` → `pg` would overwrite its `pg` (beta), and
        // VS Code's `+ pg` (beta) would overwrite VS Code's `pg` (alpha).
        // Copilot CLI reads the same `.mcp.json`, so it reports the refusal too.
        name: "rename and addition onto a name holding a different server are refused",
        enters: [
          C2_STATES.renameRefused,
          C2_STATES.additionRefused,
          C2_STATES.sharedFile,
        ],
        build: (): SyncHistory => ({
          agentA: "claude-code",
          agentB: "vscode",
          serversA: [
            { name: "neon", source: "alpha", extra: "absent" },
            { name: "pg", source: "beta", extra: "absent" },
          ],
          serversB: [{ name: "pg", source: "alpha", extra: "absent" }],
        }),
      },
      {
        // Cursor renames `api` → `pg` and adds beta as `api`; deleting
        // the old alias must not delete the server just added there.
        name: "addition keeps the name a rename vacated",
        enters: [C2_STATES.renamed, C2_STATES.reusedOldName],
        build: (): SyncHistory => ({
          agentA: "cursor",
          agentB: "vscode",
          serversA: [{ name: "api", source: "alpha", extra: "absent" }],
          serversB: [
            { name: "pg", source: "alpha", extra: "absent" },
            { name: "api", source: "beta", extra: "absent" },
          ],
        }),
      },
      {
        // Zed writes `env: {}` and `headers: {}` for both servers the
        // first run adds, where Cursor omits the fields.
        name: "zed's empty env and headers stay in sync on a second run",
        enters: [C2_STATES.emptyRecordSide, C2_STATES.emptySide],
        build: (): SyncHistory => ({
          agentA: "cursor",
          agentB: "zed",
          serversA: [
            { name: "neon", source: "local-a", extra: "absent" },
            { name: "api", source: "alpha", extra: "absent" },
          ],
          serversB: [],
        }),
      },
      {
        name: "empty headers and bare args conflict with set ones",
        enters: [C2_STATES.conflictSkipped],
        build: (): SyncHistory => ({
          agentA: "cursor",
          agentB: "zed",
          serversA: [
            { name: "api", source: "alpha", extra: "value" },
            { name: "neon", source: "local-a", extra: "absent" },
          ],
          serversB: [
            { name: "api", source: "alpha", extra: "empty" },
            { name: "pg", source: "local-a-bare", extra: "empty" },
          ],
        }),
      },
      {
        // Run 1 adds local-b to Cursor and refuses Cursor's `neon` → `pg` and
        // VS Code's `+ pg` (beta); run 2 refuses both again and writes nothing.
        name: "second run repeats the refusal and writes nothing",
        enters: [C2_STATES.refusalRepeated],
        build: (): SyncHistory => ({
          agentA: "cursor",
          agentB: "vscode",
          serversA: [
            { name: "neon", source: "alpha", extra: "absent" },
            { name: "pg", source: "beta", extra: "absent" },
          ],
          serversB: [
            { name: "pg", source: "alpha", extra: "absent" },
            { name: "search", source: "local-b", extra: "absent" },
          ],
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    runs: simulateSync(h).map((run) => expectedSyncRun(h, run)),
    unrelatedKept: true,
  }),
  reached: syncReached,
  // The driver seeds each side through the production writer, so each agent
  // stores its own shape (Zed's `{}` included), runs the real CLI twice, and
  // after each run records the exit code, every detected agent's servers, the
  // collision and conflict lines it printed, and which side files changed.
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cli-sync-"));
    try {
      const sides = [
        { agent: plan.agentA, servers: plan.serversA },
        { agent: plan.agentB, servers: plan.serversB },
      ].map(({ agent, servers }) => ({
        agent,
        servers,
        ...SYNC_SIDES[agent],
        path: join(cwd, SYNC_SIDES[agent].file),
      }));
      for (const side of sides) {
        mkdirSync(dirname(side.path), { recursive: true });
        writeFileSync(
          side.path,
          side.key === null
            ? 'unrelated = "keep-me"\n'
            : JSON.stringify({ unrelated: "keep-me", [side.key]: {} }, null, 2),
        );
        for (const server of side.servers) {
          const result = upsertServer(
            side.agent,
            server.name,
            syncServerConfig(server),
            { local: true, cwd },
          );
          if (!result.success) {
            throw new Error(
              `seeding ${server.name} into ${side.agent} failed: ${result.error}`,
            );
          }
        }
      }

      const runs = [];
      for (let run = 0; run < 2; run++) {
        const before = sides.map((side) => readFileSync(side.path, "utf-8"));
        const res = runCli(["sync", "-y"], cwd);
        const listed = await listSyncAgents(cwd);
        runs.push({
          exitCode: res.code,
          readErrors: listed.readErrors,
          agents: listed.agents,
          collisions: [...res.output.matchAll(SYNC_COLLISION_LINE)]
            .map((m) => `${m[1]}: ${m[2]} (${m[3]})`)
            .sort(),
          conflicts: [...res.output.matchAll(SYNC_CONFLICT_LINE)]
            .map((m) => `${m[1]}`)
            .sort(),
          alreadyInSync: /All servers are already in sync(?! \()/.test(
            res.output,
          ),
          changedFiles: sides
            .filter((side, i) => readFileSync(side.path, "utf-8") !== before[i])
            .map((side) => side.file)
            .sort(),
        });
      }

      observe("sync", {
        runs,
        unrelatedKept: sides.every((side) => {
          const raw = readFileSync(side.path, "utf-8");
          return side.key === null
            ? /^unrelated = "keep-me"$/m.test(raw)
            : (JSON.parse(raw) as Record<string, unknown>).unrelated ===
                "keep-me";
        }),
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
        C2_LAW,
        actual,
        expected,
        "CLI sync disagreed with the documented plan",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "second sync reports a false conflict on zed's empty env",
      law: C2_LAW,
      history: {
        constructed: "zed's empty env and headers stay in sync on a second run",
      },
      corrupt: corruptSyncRun(1, (observed) => ({
        ...observed,
        conflicts: ["@oracle/local-a"],
        alreadyInSync: false,
      })),
    },
    {
      name: "first sync converges only one direction",
      law: C2_LAW,
      history: { constructed: "cursor and vscode sync with headers" },
      corrupt: corruptSyncRun(0, (observed) => ({
        ...observed,
        agents: {
          ...(observed.agents as Record<string, unknown>),
          vscode: [
            {
              name: "neon",
              identity: "@oracle/local-b",
              command: "npx",
              args: ["-y", "@oracle/local-b"],
              headers: null,
              env: null,
            },
          ],
        },
      })),
    },
    {
      name: "rename overwrites the server holding the shorter name and exits 0",
      law: C2_LAW,
      history: {
        constructed:
          "rename and addition onto a name holding a different server are refused",
      },
      corrupt: corruptSyncRun(0, (observed) => ({
        ...observed,
        exitCode: 0,
        collisions: [],
      })),
    },
    {
      name: "deleting the old alias deletes the server added under it",
      law: C2_LAW,
      history: { constructed: "addition keeps the name a rename vacated" },
      corrupt: corruptSyncRun(0, (observed) => {
        const agents = observed.agents as Record<
          string,
          Array<{ name: string }>
        >;
        return {
          ...observed,
          agents: {
            ...agents,
            cursor: (agents.cursor ?? []).filter((s) => s.name !== "api"),
          },
        };
      }),
    },
    {
      name: "second run rewrites cursor's file while repeating the refusal",
      law: C2_LAW,
      history: {
        constructed: "second run repeats the refusal and writes nothing",
      },
      corrupt: corruptSyncRun(1, (observed) => ({
        ...observed,
        changedFiles: [".cursor/mcp.json"],
      })),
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
  readonly protoAgent: string;
}

// `resolveAgentType` lowercases `-a` values before the lookup, so only the
// names that are already lowercase (`constructor`, `__proto__`) can resolve
// through the prototype chain; both are constructed below.
const C4_PROTOTYPE_NAMES = Object.getOwnPropertyNames(Object.prototype);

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
      "CLI `remove -a cursor <name> -y` consumes one agent per -a and removes <name> from Cursor while keeping Claude Code intact; for every own property name of `Object.prototype` (`constructor`, `__proto__`, `toString`, ...), both `add-mcp <url> -a <name> -y` and `list -a <name>` exit 1 with `Invalid agents: <name>` and no TypeError; quoted and path-with-flags command targets write split command and args; and unterminated quotes exit 1 before creating any config file.",
    authority:
      "tests/e2e/cli.test.ts, src/index.ts (issue #160), and CHANGELOG.md Unreleased (#173: `-a constructor` and other built-in object property names exit with `Invalid agents`).",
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
      protoAgent: fc.constantFrom(...C4_PROTOTYPE_NAMES),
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
        name: "-a __proto__ exits 1 with Invalid agents",
        enters: [C4_STATES.prototypeRejected],
        build: () => ({
          mode: "prototype-agent-rejected",
          protoAgent: "__proto__",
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
