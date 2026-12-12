/*
This oracle owns round-trip server management across all supported agents in
`src/agents.ts`, `src/installer.ts`, `src/reader.ts`, and `src/lib.ts`.

Laws:
- A1, all supported agents round-trip upsert -> list -> identity -> update -> remove.
  For every agent in `getAgentTypes()` and every transport in
  `agent.supportedTransports`, installing two servers, reading them back via
  `listInstalledServers`, updating one, and removing it twice preserves the
  sibling server, lists extra headers (remote) or env (stdio) deep-equal at the
  agent's native key (`http_headers` on Codex, `envs` on Goose, `environment`
  on OpenCode, Kilo Code, and fx, `headers` and `env` elsewhere), computes the
  canonical `identity`, and returns `removed: true` on the first remove and
  `removed: false` on the second. Every agent except fx keeps a literal
  `Authorization` header in any letter case. fx refuses it, leaving its config
  bytes unchanged, unless `bearerTokenEnv` is set; then fx omits the header and
  writes `bearer_token_env`. So on fx without `bearerTokenEnv`, both upserts
  of the server carrying the header fail, the sibling still installs, and both
  removes succeed with `removed: false`.
- A2, GitHub Copilot CLI preserves bare-root and `mcpServers` project config
  layouts (including UTF-8 BOM-prefixed and comment-only files) without losing
  existing server configs, rewrites JSONC to strict JSON without BOM, and
  refuses malformed `.mcp.json` such as a lone `}` without changing bytes.
- A3, Claude Code `autoApproveTools` merges permissions into
  `.claude/settings.local.json` idempotently while keeping unrelated settings
  (an empty list writes the all-tools rule `mcp__<server>`), and refuses
  malformed or non-object settings without touching either file, including a
  `.mcp.json` that an earlier install wrote.
- A4, Goose non-MCP extensions (`builtin`, `platform`, `frontend`) are excluded
  from `listInstalledServers`, untouched by `removeServer`, and protected from
  overwrite by `upsertServer`, while MCP extensions list, update, and remove
  around them and non-Goose agents behave normally.
- A5, Claude Code global installs write `~/.claude.json` without `~/.claude/`
  and round-trip cleanly through `listInstalledServers` and `removeServer`.
- A6, `installServerForAgent` (`upsertServer`), `serverTransport`, and
  `unsupportedTransportError` enforce `agent.supportedTransports` before
  creating directories or editing files, rejecting unsupported remote
  transports on stdio-only `claude-desktop` while leaving existing configs
  byte-identical and allowing supported `stdio` installs.
- A7, `readJsonConfig`, `parseJsonConfig`, and `removeJsonConfigKey` accept
  UTF-8 BOM, empty, comment-only, and trailing-comma JSONC configs, refuse
  syntax errors (including unclosed block comments) with error code and
  1-based line/column and non-object roots without modifying bytes, and strip
  every copy of a duplicate server key on `removeServer` while preserving
  siblings.

Limits. A1 generates `Authorization` and `bearerTokenEnv` on remote
transports only, and puts the literal `Authorization` header on the first
server and its update only. An entry without extras may hold an empty map or
omit the key; A1 accepts both.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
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
import {
  isTransportSupported,
  serverTransport,
  unsupportedTransportError,
} from "../src/agents.js";
import { getConfigPath } from "../src/installer.js";
import { parse as parseYaml } from "yaml";

const ALL_AGENT_TYPES = getAgentTypes();

type Transport = "stdio" | "http" | "sse";

interface RoundTripHistory {
  readonly agentType: AgentType;
  readonly transport: Transport;
  readonly withExtra: boolean;
  readonly authorization: boolean;
  readonly authorizationName: "Authorization" | "authorization";
  readonly bearerTokenEnv: boolean;
  readonly serverA: string;
  readonly serverB: string;
}

/*
Each agent's native shape, stated from the e2e tests that assert it rather
than from `transformConfig`. `headers` and `env` are the canonical
`McpServerConfig` names (SDK reference), which an agent keeps unless its
schema renames them. tests/e2e/install.test.ts asserts the renames: Codex
`http_headers` (line 835), Goose `envs` (line 514), OpenCode `environment`
(line 318), Kilo Code `environment` (line 1509), and fx `environment` (line
1818). fx refuses a literal Authorization header (CHANGELOG 2.2.0) and alone
carries `bearer_token_env` (CHANGELOG 2.3.0). A `Record` over `AgentType`
makes a new agent fail to typecheck until its shape is stated.
*/
interface NativeShape {
  readonly headers: string;
  readonly env: string;
  readonly bearerTokenEnv: string | null;
  readonly literalAuthorization: "kept" | "refused";
}

const STANDARD_SHAPE: NativeShape = {
  headers: "headers",
  env: "env",
  bearerTokenEnv: null,
  literalAuthorization: "kept",
};

const NATIVE_SHAPE: Readonly<Record<AgentType, NativeShape>> = {
  amp: STANDARD_SHAPE,
  antigravity: STANDARD_SHAPE,
  cline: STANDARD_SHAPE,
  "cline-cli": STANDARD_SHAPE,
  "claude-code": STANDARD_SHAPE,
  "claude-desktop": STANDARD_SHAPE,
  codex: { ...STANDARD_SHAPE, headers: "http_headers" },
  cursor: STANDARD_SHAPE,
  devin: STANDARD_SHAPE,
  "factory-droid": STANDARD_SHAPE,
  fx: {
    headers: "headers",
    env: "environment",
    bearerTokenEnv: "bearer_token_env",
    literalAuthorization: "refused",
  },
  "gemini-cli": STANDARD_SHAPE,
  goose: { ...STANDARD_SHAPE, env: "envs" },
  "github-copilot-cli": STANDARD_SHAPE,
  "grok-build": STANDARD_SHAPE,
  hermes: STANDARD_SHAPE,
  junie: STANDARD_SHAPE,
  "kilo-code": { ...STANDARD_SHAPE, env: "environment" },
  "kimi-code": STANDARD_SHAPE,
  "kiro-cli": STANDARD_SHAPE,
  mastracode: STANDARD_SHAPE,
  mcporter: STANDARD_SHAPE,
  openclaw: STANDARD_SHAPE,
  opencode: { ...STANDARD_SHAPE, env: "environment" },
  pi: STANDARD_SHAPE,
  vscode: STANDARD_SHAPE,
  windsurf: STANDARD_SHAPE,
  zed: STANDARD_SHAPE,
};

const ORACLE_BEARER_ENV = "ORACLE_TOKEN";

const RT_STATES = {
  localAgent: "project-capable agent",
  globalOnlyAgent: "global-only agent",
  withExtra: "with headers or env",
  withoutExtra: "without headers or env",
  authorizationKept: "literal Authorization header kept",
  authorizationRefused: "literal Authorization header refused",
  authorizationOmitted: "Authorization omitted for bearer_token_env",
  authorizationLowercase: "lowercase authorization header",
} as const;

function pairState(agentType: AgentType, transport: Transport): string {
  return `pair ${agentType} ${transport}`;
}

const RT_PAIRS: ReadonlyArray<readonly [AgentType, Transport]> =
  ALL_AGENT_TYPES.flatMap((agentType) =>
    agents[agentType].supportedTransports.map(
      (transport) => [agentType, transport] as const,
    ),
  );

const ALL_RT_STATES: ReadonlyArray<string> = [
  ...Object.values(RT_STATES),
  ...RT_PAIRS.map(([agentType, transport]) => pairState(agentType, transport)),
];

interface ConfigAxes {
  readonly withExtra: boolean;
  readonly authorization: boolean;
  readonly authorizationName: RoundTripHistory["authorizationName"];
  readonly bearerTokenEnv: boolean;
}

function buildConfig(
  transport: Transport,
  variant: "a" | "b" | "updated",
  axes: ConfigAxes,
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
        ...(axes.withExtra ? { env: { ORACLE_KEY: `val-${variant}` } } : {}),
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
  const headers: Record<string, string> = {
    ...(axes.withExtra ? { "X-Oracle-Key": `val-${variant}` } : {}),
    ...(axes.authorization
      ? { [axes.authorizationName]: `Bearer val-${variant}` }
      : {}),
  };
  return {
    config: {
      type: transport,
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(axes.bearerTokenEnv ? { bearerTokenEnv: ORACLE_BEARER_ENV } : {}),
    },
    expectedIdentity: url,
  };
}

const rtArbitrary = fc.record<RoundTripHistory>({
  agentType: fc.constantFrom(...ALL_AGENT_TYPES),
  transport: fc.constantFrom("stdio" as const, "http" as const, "sse" as const),
  withExtra: fc.boolean(),
  authorization: fc.boolean(),
  authorizationName: fc.constantFrom(
    "Authorization" as const,
    "authorization" as const,
  ),
  bearerTokenEnv: fc.boolean(),
  serverA: fc.constantFrom("alpha", "srv-a", "neon"),
  serverB: fc.constantFrom("beta", "srv-b", "github"),
});

/*
An unsupported transport falls back to stdio, the one transport every agent
supports. Authorization and bearerTokenEnv are remote-only (README: the
`--bearer-token-env` flag and `--header` apply to remote servers), so a stdio
plan drops them. The literal Authorization header goes on the first server
and its update only, so on fx the sibling still installs and a refused update
lands on an existing file.
*/
function resolveRt(h: RoundTripHistory) {
  const agent = agents[h.agentType];
  const transport: Transport = agent.supportedTransports.includes(h.transport)
    ? h.transport
    : "stdio";
  const remote = transport !== "stdio";
  const serverB = h.serverB === h.serverA ? `${h.serverB}-2` : h.serverB;
  const useLocal = Boolean(agent.localConfigPath);
  const aAxes: ConfigAxes = {
    withExtra: h.withExtra,
    authorization: remote && h.authorization,
    authorizationName: h.authorizationName,
    bearerTokenEnv: remote && h.bearerTokenEnv,
  };
  const bAxes: ConfigAxes = { ...aAxes, authorization: false };
  return {
    agentType: h.agentType,
    transport,
    useLocal,
    serverA: h.serverA,
    serverB,
    a: buildConfig(transport, "a", aAxes),
    b: buildConfig(transport, "b", bAxes),
    aUpdated: buildConfig(transport, "updated", aAxes),
  };
}

type RtPlan = ReturnType<typeof resolveRt>;

function hasAuthorization(config: McpServerConfig): boolean {
  return Object.keys(config.headers ?? {}).some(
    (name) => name.toLowerCase() === "authorization",
  );
}

function rtReached(plan: RtPlan): string[] {
  const shape = NATIVE_SHAPE[plan.agentType];
  const configs = [plan.a.config, plan.b.config, plan.aUpdated.config];
  const extras = configs.some((c) => c.headers ?? c.env);
  const authorization = hasAuthorization(plan.a.config);
  return [
    pairState(plan.agentType, plan.transport),
    plan.useLocal ? RT_STATES.localAgent : RT_STATES.globalOnlyAgent,
    extras ? RT_STATES.withExtra : RT_STATES.withoutExtra,
    ...(authorization && shape.literalAuthorization === "kept"
      ? [RT_STATES.authorizationKept]
      : []),
    ...(authorization &&
    shape.literalAuthorization === "refused" &&
    plan.a.config.bearerTokenEnv === undefined
      ? [RT_STATES.authorizationRefused]
      : []),
    ...(authorization &&
    shape.literalAuthorization === "refused" &&
    plan.a.config.bearerTokenEnv !== undefined
      ? [RT_STATES.authorizationOmitted]
      : []),
    ...(plan.a.config.headers?.authorization !== undefined
      ? [RT_STATES.authorizationLowercase]
      : []),
  ];
}

function rtHistory(
  name: string,
  agentType: AgentType,
  transport: Transport,
  axes: ConfigAxes,
  edges: ReadonlyArray<string> = [],
): ConstructedHistory<RoundTripHistory> {
  return {
    name,
    enters: [
      pairState(agentType, transport),
      agents[agentType].localConfigPath
        ? RT_STATES.localAgent
        : RT_STATES.globalOnlyAgent,
      axes.withExtra ? RT_STATES.withExtra : RT_STATES.withoutExtra,
      ...edges,
    ],
    build: (base): RoundTripHistory => ({
      ...base,
      agentType,
      transport,
      ...axes,
    }),
  };
}

const NO_EXTRAS: ConfigAxes = {
  withExtra: false,
  authorization: false,
  authorizationName: "Authorization",
  bearerTokenEnv: false,
};

/*
One constructed history per (agent, transport) pair in `supportedTransports`,
each with extras, and with a literal Authorization header on every remote
pair whose agent keeps it. The rest enter the Authorization edges on fx, a
lowercase header name, and an entry without extras on the agents that write
an empty map for one (CHANGELOG 2.8.0).
*/
const RT_CONSTRUCTED: ReadonlyArray<ConstructedHistory<RoundTripHistory>> = [
  ...RT_PAIRS.map(([agentType, transport]) => {
    const authorization =
      transport !== "stdio" &&
      NATIVE_SHAPE[agentType].literalAuthorization === "kept";
    return rtHistory(
      `${agentType} ${transport} round-trip`,
      agentType,
      transport,
      {
        withExtra: true,
        authorization,
        authorizationName: "Authorization",
        bearerTokenEnv: false,
      },
      authorization ? [RT_STATES.authorizationKept] : [],
    );
  }),
  rtHistory(
    "fx refuses a literal Authorization header",
    "fx",
    "http",
    {
      withExtra: true,
      authorization: true,
      authorizationName: "Authorization",
      bearerTokenEnv: false,
    },
    [RT_STATES.authorizationRefused],
  ),
  rtHistory(
    "fx refuses a lowercase authorization header",
    "fx",
    "http",
    {
      withExtra: true,
      authorization: true,
      authorizationName: "authorization",
      bearerTokenEnv: false,
    },
    [RT_STATES.authorizationRefused, RT_STATES.authorizationLowercase],
  ),
  rtHistory(
    "fx omits Authorization when bearerTokenEnv is set",
    "fx",
    "sse",
    {
      withExtra: true,
      authorization: true,
      authorizationName: "Authorization",
      bearerTokenEnv: true,
    },
    [RT_STATES.authorizationOmitted],
  ),
  rtHistory(
    "codex keeps a lowercase authorization header",
    "codex",
    "http",
    {
      withExtra: true,
      authorization: true,
      authorizationName: "authorization",
      bearerTokenEnv: false,
    },
    [RT_STATES.authorizationKept, RT_STATES.authorizationLowercase],
  ),
  ...(
    [
      ["zed", "stdio"],
      ["zed", "http"],
      ["goose", "stdio"],
      ["goose", "http"],
      ["opencode", "stdio"],
      ["kilo-code", "stdio"],
    ] as const
  ).map(([agentType, transport]) =>
    rtHistory(
      `${agentType} ${transport} round-trip without extras`,
      agentType,
      transport,
      NO_EXTRAS,
    ),
  ),
];

interface ListedEntry {
  readonly name: string;
  readonly identity: string;
  readonly extras: Record<string, string> | null;
  readonly bearer: string | null;
}

/*
What a caller reads back for one server: its canonical identity, the extras
at the agent's native key, and fx's `bearer_token_env`. An empty map and a
missing key are the same extras (CHANGELOG 2.8.0: Zed, Goose, OpenCode, and
Kilo Code write an empty object where other agents leave the field out), so
both project to `null`.
*/
function projectEntry(
  plan: RtPlan,
  entry: { name: string; identity: string; config: Record<string, unknown> },
): ListedEntry {
  const shape = NATIVE_SHAPE[plan.agentType];
  const raw =
    entry.config[plan.transport === "stdio" ? shape.env : shape.headers];
  const extras =
    raw === undefined ||
    (typeof raw === "object" && raw !== null && Object.keys(raw).length === 0)
      ? null
      : (raw as Record<string, string>);
  const bearer =
    shape.bearerTokenEnv === null
      ? null
      : ((entry.config[shape.bearerTokenEnv] as string | undefined) ?? null);
  return { name: entry.name, identity: entry.identity, extras, bearer };
}

const TIMEOUT = 30_000;

/*
Global config paths resolve once from the sandbox HOME, and the gap check runs
several copies of this file at once in one process, so every driver that
writes a global path holds this lock. A history holds it for milliseconds,
so a lock older than STALE_LOCK_MS belongs to a copy that was stopped
mid-history. Release removes the lock only while it still holds this
holder's token, so a holder whose lock was broken as stale leaves the next
holder's lock in place.
*/
const HOME_LOCK = join(homedir(), ".all-agents-oracle.lock");
const HOME_LOCK_TOKEN = join(HOME_LOCK, "token");
const STALE_LOCK_MS = 5_000;

const readLockToken = () =>
  existsSync(HOME_LOCK_TOKEN) ? readFileSync(HOME_LOCK_TOKEN, "utf-8") : null;

async function lockHome(): Promise<() => void> {
  const token = randomUUID();
  for (;;) {
    try {
      mkdirSync(HOME_LOCK);
      writeFileSync(HOME_LOCK_TOKEN, token);
      return () => {
        if (readLockToken() === token) {
          rmSync(HOME_LOCK, { recursive: true, force: true });
        }
      };
    } catch (error) {
      if (
        !(error instanceof Error && "code" in error && error.code === "EEXIST")
      ) {
        throw error;
      }
      const held = statSync(HOME_LOCK, { throwIfNoEntry: false });
      if (held && Date.now() - held.mtimeMs > STALE_LOCK_MS) {
        rmSync(HOME_LOCK, { recursive: true, force: true });
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
}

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
      "For every supported agent and every transport in its supportedTransports, upserting two servers, updating one, and removing it twice succeeds, preserves the sibling server, lists each server's extra headers (remote) or env (stdio) deep-equal at the agent's native key, computes canonical identities via extractServerIdentity, and returns removed: true then removed: false. Every agent except fx keeps a literal Authorization header in any letter case; fx refuses it (success: false, config bytes unchanged) unless bearerTokenEnv is set, when fx omits the header and writes bearer_token_env. On fx without bearerTokenEnv, both upserts of the server carrying the header fail, the sibling still installs, and both removes succeed with removed: false.",
    authority:
      'README.md agent table, capability-gated fields table, and "When `--bearer-token-env` and `--header Authorization` are both set, fx omits the Authorization header and writes `bearer_token_env`. Other agents keep the header."; web/content/docs/03-sdk/01-reference.mdx SDK contract, including "removeServer ... Succeeds (with `removed: false`) when the config or entry doesn\'t exist."; tests/installer.test.ts "fx drops Authorization when bearerTokenEnv is set; Cursor keeps the shared header object intact" (lowercase authorization); CHANGELOG 2.2.0, 2.3.0, and 2.8.0; tests/e2e/install.test.ts native env and header keys. Decision by Andre Landgraf (GitHub andrelandgraf), 2026-08-23: add-mcp refuses to write a literal Authorization header into ~/.fx/mcp.json and other agents in the same run still receive it (#105). Decision by Andre Landgraf (GitHub andrelandgraf), 2026-08-23: when bearerTokenEnv is set, fx omits the Authorization header and writes bearer_token_env; other agents keep the header; Authorization-only on fx still fails (#106).',
    limits:
      "Uses project scope for project-capable agents and global scope for global-only agents. Authorization and bearerTokenEnv are generated on remote transports only, and the literal Authorization header on the first server and its update only. An empty extras map and a missing extras key are accepted as the same.",
  },
  histories: {
    arbitrary: rtArbitrary,
    runs: 30,
    fixedSeeds: [20261210],
    // Every pair is its own constructed history, and extra bases vary only
    // the server names; five bases per pair doubles the file's runtime.
    bases: 1,
    states: ALL_RT_STATES,
    measured: [],
    constructed: RT_CONSTRUCTED,
  },
  resolve: resolveRt,
  /*
  A step model over the three upserts. An upsert is refused only when the
  agent refuses a literal Authorization header and the config names no
  bearerTokenEnv; a refused upsert leaves the server map as it was. A kept
  server lists its identity and its extras at the native key, minus the
  Authorization header on an agent that trades it for bearer_token_env.
  */
  model: (plan) => {
    const shape = NATIVE_SHAPE[plan.agentType];
    const accepted = (config: McpServerConfig) =>
      !(
        shape.literalAuthorization === "refused" &&
        hasAuthorization(config) &&
        config.bearerTokenEnv === undefined
      );
    const listed = (
      name: string,
      built: { config: McpServerConfig; expectedIdentity: string },
    ): ListedEntry => {
      const { config } = built;
      const source =
        plan.transport === "stdio"
          ? config.env
          : shape.literalAuthorization === "refused"
            ? Object.fromEntries(
                Object.entries(config.headers ?? {}).filter(
                  ([key]) => key.toLowerCase() !== "authorization",
                ),
              )
            : config.headers;
      const extras =
        source && Object.keys(source).length > 0 ? { ...source } : null;
      const bearer =
        shape.bearerTokenEnv !== null && config.bearerTokenEnv !== undefined
          ? config.bearerTokenEnv
          : null;
      return { name, identity: built.expectedIdentity, extras, bearer };
    };
    const byName = (entries: ListedEntry[]) =>
      entries.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    const okA = accepted(plan.a.config);
    const okB = accepted(plan.b.config);
    const okA2 = accepted(plan.aUpdated.config);
    const aAfterUpdate = okA2 ? [listed(plan.serverA, plan.aUpdated)] : [];
    const bListed = okB ? [listed(plan.serverB, plan.b)] : [];
    return {
      upserts: [okA, okB, okA2],
      aWroteFile: [okA, okA2],
      afterAdd: byName([
        ...(okA ? [listed(plan.serverA, plan.a)] : []),
        ...bListed,
      ]),
      afterUpdate: byName([...aAfterUpdate, ...bListed]),
      rm1: { success: true, removed: aAfterUpdate.length > 0 },
      rm2: { success: true, removed: false },
      afterRemove: bListed,
    };
  },
  reached: rtReached,
  driver: async (plan: RtPlan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-all-agents-oracle-"));
    const opts = plan.useLocal
      ? ({ local: true, cwd } as const)
      : ({ local: false } as const);
    const listOpts = plan.useLocal
      ? { agents: [plan.agentType], cwd }
      : { global: true, agents: [plan.agentType] };
    const configPath = getConfigPath(
      agents[plan.agentType],
      plan.useLocal ? { local: true, cwd } : { local: false },
    );
    const globalConfigPath = plan.useLocal ? null : configPath;
    const bytes = () =>
      existsSync(configPath) ? readFileSync(configPath, "utf-8") : null;
    const releaseHome = globalConfigPath ? await lockHome() : () => {};
    try {
      if (globalConfigPath) {
        rmSync(globalConfigPath, { force: true });
      }
      const beforeA = bytes();
      const upA = upsertServer(
        plan.agentType,
        plan.serverA,
        plan.a.config,
        opts,
      );
      const afterA = bytes();
      const upB = upsertServer(
        plan.agentType,
        plan.serverB,
        plan.b.config,
        opts,
      );
      const list1 = await listInstalledServers(listOpts);
      const beforeA2 = bytes();
      const upA2 = upsertServer(
        plan.agentType,
        plan.serverA,
        plan.aUpdated.config,
        opts,
      );
      const afterA2 = bytes();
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
          .map((s) => ({
            name: s.serverName,
            identity: s.identity,
            config: s.config,
          }))
          .sort((x, y) => (x.name < y.name ? -1 : 1));

      observe("lifecycle", {
        upserts: [upA.success, upB.success, upA2.success],
        aWroteFile: [afterA !== beforeA, afterA2 !== beforeA2],
        afterAdd: pick(list1),
        afterUpdate: pick(list2),
        rm1: { success: rm1.success, removed: rm1.removed },
        rm2: { success: rm2.success, removed: rm2.removed },
        afterRemove: pick(list3),
      });
    } finally {
      if (globalConfigPath) {
        rmSync(globalConfigPath, { force: true });
      }
      releaseHome();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  /*
  The driver records each listed server's raw config; the check projects it
  through the agent's native shape, so extras written under another key, or
  moved between headers and env, read as missing.
  */
  check: (plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "lifecycle")?.value as
      | LifecycleObservation
      | undefined;
    const project = (entries: LifecycleObservation["afterAdd"] | undefined) =>
      (entries ?? []).map((entry) => projectEntry(plan, entry));
    return (
      differs(
        "agent round-trip",
        "A1 all supported agents round-trip",
        actual && {
          upserts: actual.upserts,
          aWroteFile: actual.aWroteFile,
          afterAdd: project(actual.afterAdd),
          afterUpdate: project(actual.afterUpdate),
          rm1: actual.rm1,
          rm2: actual.rm2,
          afterRemove: project(actual.afterRemove),
        },
        expected,
        "agent round-trip lifecycle deviated from contract",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "second remove reports removed: true",
      law: "A1 all supported agents round-trip",
      history: { constructed: "cursor http round-trip" },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          rm2: { success: true, removed: true },
        })),
    },
    {
      name: "extra headers written under a renamed key",
      law: "A1 all supported agents round-trip",
      history: { constructed: "cursor http round-trip" },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          afterUpdate: value.afterUpdate.map((entry) => {
            const { headers, ...rest } = entry.config;
            return { ...entry, config: { ...rest, header_list: headers } };
          }),
        })),
    },
    {
      name: "extra env moved under headers",
      law: "A1 all supported agents round-trip",
      history: { constructed: "goose stdio round-trip" },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          afterRemove: value.afterRemove.map((entry) => {
            const { envs, ...rest } = entry.config;
            return { ...entry, config: { ...rest, headers: envs } };
          }),
        })),
    },
    {
      name: "non-fx agent drops the literal Authorization header",
      law: "A1 all supported agents round-trip",
      history: { constructed: "cursor http round-trip" },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          afterAdd: value.afterAdd.map((entry) => ({
            ...entry,
            config: {
              ...entry.config,
              headers: Object.fromEntries(
                Object.entries(
                  (entry.config.headers ?? {}) as Record<string, string>,
                ).filter(([key]) => key !== "Authorization"),
              ),
            },
          })),
        })),
    },
    {
      name: "fx writes the literal Authorization header",
      law: "A1 all supported agents round-trip",
      history: { constructed: "fx refuses a literal Authorization header" },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          upserts: [true, true, true],
          aWroteFile: [true, true],
        })),
    },
    {
      name: "fx keeps Authorization beside bearer_token_env",
      law: "A1 all supported agents round-trip",
      history: {
        constructed: "fx omits Authorization when bearerTokenEnv is set",
      },
      corrupt: (trace) =>
        corruptLifecycle(trace, (value) => ({
          ...value,
          afterUpdate: value.afterUpdate.map((entry) => ({
            ...entry,
            config: {
              ...entry.config,
              headers: {
                ...((entry.config.headers ?? {}) as Record<string, string>),
                Authorization: "Bearer val-updated",
              },
            },
          })),
        })),
    },
  ],
});

interface LifecycleObservation {
  readonly upserts: ReadonlyArray<boolean>;
  readonly aWroteFile: ReadonlyArray<boolean>;
  readonly afterAdd: ReadonlyArray<{
    name: string;
    identity: string;
    config: Record<string, unknown>;
  }>;
  readonly afterUpdate: LifecycleObservation["afterAdd"];
  readonly rm1: { success: boolean; removed: boolean };
  readonly rm2: { success: boolean; removed: boolean };
  readonly afterRemove: LifecycleObservation["afterAdd"];
}

function corruptLifecycle(
  trace: ReadonlyArray<Observation>,
  corrupt: (value: LifecycleObservation) => LifecycleObservation,
): Observation[] {
  return trace.map((o) =>
    o.checkpoint === "lifecycle"
      ? {
          checkpoint: o.checkpoint,
          value: corrupt(o.value as LifecycleObservation),
        }
      : o,
  );
}

// A2: Copilot CLI bare-root layout preservation, UTF-8 BOM, empty comments, and malformed refusal
type CopilotInputKind = "valid" | "comment-only" | "lone-close-brace";

interface CopilotHistory {
  readonly kind: CopilotInputKind;
  readonly bareRoot: boolean;
  readonly hasComment: boolean;
  readonly withBom: boolean;
  readonly newName: string;
}

const COPILOT_STATES = {
  bareRoot: "bare root server map layout preserved",
  commented: "JSONC comments stripped to strict JSON",
  bomStripped: "UTF-8 BOM accepted and rewritten as strict JSON without BOM",
  commentOnly:
    "comment-only .mcp.json treated as empty and overwritten cleanly",
  loneBraceRefused: "lone closing brace refused without modifying bytes",
} as const;

oracleProperty({
  id: "A2 Copilot CLI preserves root layout, strips BOM/comments to strict JSON, and refuses lone }",
  owns: [
    "src/installer.ts#rewriteCopilotCliConfig",
    "src/formats/json.ts#rewriteJsoncAsJson",
    "src/agents.ts#parseCopilotProjectFile",
  ],
  law: {
    statement:
      "When writing a GitHub Copilot CLI project config (.mcp.json) that starts with a bare root server map, mcpServers map, or comment-only empty file (with or without JSONC comments or a UTF-8 BOM), upsertServer preserves the existing layout and server configs and leaves strict JSON without BOM parseable by JSON.parse; malformed input such as a lone closing brace is refused without modifying bytes and reported as an error by listInstalledServers.",
    authority:
      "tests/lib.test.ts GitHub Copilot CLI tests, src/agents.ts#parseCopilotProjectFile, and src/installer.ts#rewriteCopilotCliConfig (issue #158).",
    limits: "Project scope (.mcp.json) only.",
  },
  histories: {
    arbitrary: fc.record<CopilotHistory>({
      kind: fc.constantFrom("valid", "comment-only", "lone-close-brace"),
      bareRoot: fc.boolean(),
      hasComment: fc.boolean(),
      withBom: fc.boolean(),
      newName: fc.constantFrom("neon", "github", "stripe"),
    }),
    runs: 18,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(COPILOT_STATES),
    measured: [],
    constructed: [
      {
        name: "bare root map with JSONC comment",
        enters: [COPILOT_STATES.bareRoot, COPILOT_STATES.commented],
        build: () => ({
          kind: "valid",
          bareRoot: true,
          hasComment: true,
          withBom: false,
          newName: "neon",
        }),
      },
      {
        name: "UTF-8 BOM bare root map rewritten without BOM",
        enters: [COPILOT_STATES.bareRoot, COPILOT_STATES.bomStripped],
        build: () => ({
          kind: "valid",
          bareRoot: true,
          hasComment: false,
          withBom: true,
          newName: "github",
        }),
      },
      {
        name: "comment-only .mcp.json treated as empty",
        enters: [COPILOT_STATES.commentOnly],
        build: () => ({
          kind: "comment-only",
          bareRoot: false,
          hasComment: true,
          withBom: false,
          newName: "stripe",
        }),
      },
      {
        name: "UTF-8 BOM comment-only .mcp.json treated as empty and rewritten without BOM",
        enters: [COPILOT_STATES.commentOnly],
        build: () => ({
          kind: "comment-only",
          bareRoot: false,
          hasComment: false,
          withBom: true,
          newName: "neon",
        }),
      },
      {
        name: "lone closing brace refused",
        enters: [COPILOT_STATES.loneBraceRefused],
        build: () => ({
          kind: "lone-close-brace",
          bareRoot: false,
          hasComment: false,
          withBom: false,
          newName: "neon",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    if (h.kind === "lone-close-brace") {
      return {
        success: false,
        strictJsonOk: false,
        hasBomAfter: h.withBom,
        bytesUnchanged: true,
        listHasError: true,
        bareRootPreserved: false,
        servers: [] as (readonly [string, string])[],
        listedServers: [] as (readonly [string, string])[],
      };
    }
    if (h.kind === "comment-only") {
      const onlyNew = [[h.newName, "https://new.example/mcp"] as const];
      return {
        success: true,
        strictJsonOk: true,
        hasBomAfter: false,
        bytesUnchanged: false,
        listHasError: false,
        bareRootPreserved: false,
        servers: onlyNew,
        listedServers: onlyNew,
      };
    }
    const both = [
      ["existing", "https://existing.example/mcp"] as const,
      [h.newName, "https://new.example/mcp"] as const,
    ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return {
      success: true,
      strictJsonOk: true,
      hasBomAfter: false,
      bytesUnchanged: false,
      listHasError: false,
      bareRootPreserved: h.bareRoot,
      servers: both,
      listedServers: both,
    };
  },
  reached: (h) => [
    ...(h.kind === "valid" && h.bareRoot ? [COPILOT_STATES.bareRoot] : []),
    ...(h.kind === "valid" && h.hasComment ? [COPILOT_STATES.commented] : []),
    ...(h.kind === "valid" && h.withBom ? [COPILOT_STATES.bomStripped] : []),
    ...(h.kind === "comment-only" ? [COPILOT_STATES.commentOnly] : []),
    ...(h.kind === "lone-close-brace" ? [COPILOT_STATES.loneBraceRefused] : []),
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-copilot-oracle-"));
    try {
      const mcpPath = join(cwd, ".mcp.json");
      const bom = plan.withBom ? "\uFEFF" : "";
      const comment = plan.hasComment ? "// copilot comment\n" : "";
      const body =
        plan.kind === "lone-close-brace"
          ? `${bom}}`
          : plan.kind === "comment-only"
            ? `${bom}// only comments\n`
            : plan.bareRoot
              ? `${bom}${comment}{\n  "existing": { "type": "http", "url": "https://existing.example/mcp" }\n}\n`
              : `${bom}${comment}{\n  "mcpServers": {\n    "existing": { "type": "http", "url": "https://existing.example/mcp" }\n  }\n}\n`;
      writeFileSync(mcpPath, body);

      const res = upsertServer(
        "github-copilot-cli",
        plan.newName,
        { type: "http", url: "https://new.example/mcp" },
        { local: true, cwd },
      );

      const raw = readFileSync(mcpPath, "utf-8");
      const hasBomAfter = raw.startsWith("\uFEFF");
      const bytesUnchanged = raw === body;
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
        hasBomAfter,
        bytesUnchanged,
        listHasError: Boolean(listed[0]?.error),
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
        expected,
        "Copilot CLI config lost existing server/layout, failed BOM handling, or accepted lone }",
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
    {
      name: "lone closing brace accepted as empty",
      law: "A2 Copilot CLI layout preservation and strict JSON",
      history: { constructed: "lone closing brace refused" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "copilot"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  success: true,
                  bytesUnchanged: false,
                  listHasError: false,
                },
              }
            : o,
        ),
    },
  ],
});

// A3: Claude Code autoApproveTools idempotent merge & bad-settings refusal
type SettingsKind =
  | "absent"
  | "valid-existing"
  | "malformed-json"
  | "root-array"
  | "root-string"
  | "root-number"
  | "root-boolean"
  | "root-null"
  | "permissions-array"
  | "permissions-string"
  | "permissions-number"
  | "permissions-boolean"
  | "permissions-null"
  | "allow-string"
  | "allow-number"
  | "allow-object"
  | "allow-null";

interface AutoApproveHistory {
  readonly settingsKind: SettingsKind;
  readonly tools: ReadonlyArray<string>;
  readonly existingMcpJson: boolean;
}

const AA_STATES = {
  fresh: "settings.local.json created",
  merged: "existing settings.local.json preserved and merged",
  allTools: "empty autoApproveTools approves all tools as mcp__<server>",
  existingMcpJsonKept:
    "pre-existing .mcp.json left unchanged by a refused upsert",
  refusedMalformed: "malformed JSON settings refused without touching files",
  refusedRoot: "non-object root settings refused without touching files",
  refusedPermissions:
    "non-object permissions settings refused without touching files",
  refusedAllow:
    "non-array permissions.allow settings refused without touching files",
} as const;

const INVALID_SETTINGS_CONTENT: Readonly<
  Partial<Record<SettingsKind, string>>
> = {
  "malformed-json": '{ "permissions": ',
  "root-array": '["keep-me"]\n',
  "root-string": '"keep-me"\n',
  "root-number": "42\n",
  "root-boolean": "true\n",
  "root-null": "null\n",
  "permissions-array": '{ "permissions": ["keep-me"] }\n',
  "permissions-string": '{ "permissions": "keep-me" }\n',
  "permissions-number": '{ "permissions": 42 }\n',
  "permissions-boolean": '{ "permissions": true }\n',
  "permissions-null": '{ "permissions": null }\n',
  "allow-string": '{ "permissions": { "allow": "Bash(ls)" } }\n',
  "allow-number": '{ "permissions": { "allow": 42 } }\n',
  "allow-object": '{ "permissions": { "allow": { "a": 1 } } }\n',
  "allow-null": '{ "permissions": { "allow": null } }\n',
};

function isValidSettingsKind(kind: SettingsKind): boolean {
  return kind === "absent" || kind === "valid-existing";
}

oracleProperty({
  id: "A3 Claude Code autoApproveTools merges valid settings and refuses invalid ones",
  owns: ["src/installer.ts#installServerForAgent"],
  law: {
    statement:
      "Upserting a Claude Code server with autoApproveTools twice merges mcp__<server>__<tool> rules (mcp__<server> when autoApproveTools is empty) into .claude/settings.local.json idempotently without dropping existing keys or rules; when settings.local.json has malformed JSON, a non-object root, a non-object/null permissions field, or a non-array/null permissions.allow field, upsertServer fails naming the file and leaves both settings.local.json and .mcp.json unchanged.",
    authority:
      "tests/installer.test.ts and tests/lib.test.ts Claude Code autoApproveTools tests (issue #159); README.md auto-approve section (`mcp__<server>` for all tools); src/types.ts and web/content/docs/03-sdk/01-reference.mdx (an empty autoApproveTools means all tools); CHANGELOG 1.12.0.",
    limits:
      "Covers parse and shape failures before writing; does not cover post-write I/O errors.",
  },
  histories: {
    arbitrary: fc.record<AutoApproveHistory>({
      settingsKind: fc.constantFrom<SettingsKind>(
        "absent",
        "valid-existing",
        "malformed-json",
        "root-array",
        "root-string",
        "root-number",
        "root-boolean",
        "root-null",
        "permissions-array",
        "permissions-string",
        "permissions-number",
        "permissions-boolean",
        "permissions-null",
        "allow-string",
        "allow-number",
        "allow-object",
        "allow-null",
      ),
      tools: fc.uniqueArray(fc.constantFrom("query", "describe", "run_sql"), {
        minLength: 0,
        maxLength: 3,
      }),
      existingMcpJson: fc.boolean(),
    }),
    runs: 30,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(AA_STATES),
    measured: [],
    constructed: [
      {
        name: "create fresh settings.local.json",
        enters: [AA_STATES.fresh],
        build: () => ({
          settingsKind: "absent" as const,
          tools: ["query", "run_sql"],
          existingMcpJson: false,
        }),
      },
      {
        name: "approve all tools into a fresh settings.local.json",
        enters: [AA_STATES.fresh, AA_STATES.allTools],
        build: () => ({
          settingsKind: "absent" as const,
          tools: [],
          existingMcpJson: true,
        }),
      },
      {
        name: "refuse malformed settings.local.json beside an existing .mcp.json",
        enters: [AA_STATES.refusedMalformed, AA_STATES.existingMcpJsonKept],
        build: () => ({
          settingsKind: "malformed-json" as const,
          tools: [],
          existingMcpJson: true,
        }),
      },
      {
        name: "refuse null permissions.allow beside an existing .mcp.json",
        enters: [AA_STATES.refusedAllow, AA_STATES.existingMcpJsonKept],
        build: () => ({
          settingsKind: "allow-null" as const,
          tools: ["describe"],
          existingMcpJson: true,
        }),
      },
      {
        name: "merge into existing settings.local.json",
        enters: [AA_STATES.merged],
        build: () => ({
          settingsKind: "valid-existing" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse malformed settings.local.json",
        enters: [AA_STATES.refusedMalformed],
        build: () => ({
          settingsKind: "malformed-json" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse array root settings.local.json",
        enters: [AA_STATES.refusedRoot],
        build: () => ({
          settingsKind: "root-array" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse string root settings.local.json",
        enters: [AA_STATES.refusedRoot],
        build: () => ({
          settingsKind: "root-string" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse string permissions in settings.local.json",
        enters: [AA_STATES.refusedPermissions],
        build: () => ({
          settingsKind: "permissions-string" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse null permissions in settings.local.json",
        enters: [AA_STATES.refusedPermissions],
        build: () => ({
          settingsKind: "permissions-null" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
      {
        name: "refuse null permissions.allow in settings.local.json",
        enters: [AA_STATES.refusedAllow],
        build: () => ({
          settingsKind: "allow-null" as const,
          tools: ["query"],
          existingMcpJson: false,
        }),
      },
    ],
  },
  resolve: (h) => h,
  /*
  An empty tool list is the README's all-tools rule, `mcp__<server>`; any
  other list adds one `mcp__<server>__<tool>` rule per tool. The `.mcp.json`
  holds the sibling a prior upsert wrote plus `neon` on success, and only the
  sibling, byte for byte, on refusal.
  */
  model: (h) => {
    const sibling = h.existingMcpJson ? ["keep"] : [];
    if (!isValidSettingsKind(h.settingsKind)) {
      return {
        ok: false,
        errorNamesSettings: true,
        settingsUnchanged: true,
        siblingOk: true,
        mcpJsonUnchanged: true,
        mcpJsonServers: sibling,
        themeKept: true,
        allow: [] as Array<string>,
      };
    }
    const added =
      h.tools.length === 0
        ? ["mcp__neon"]
        : h.tools.map((t) => `mcp__neon__${t}`);
    const allow = (
      h.settingsKind === "valid-existing"
        ? ["Bash(git status)", ...added]
        : added
    ).sort();
    return {
      ok: true,
      errorNamesSettings: false,
      settingsUnchanged: false,
      siblingOk: true,
      mcpJsonUnchanged: false,
      mcpJsonServers: [...sibling, "neon"].sort(),
      themeKept: true,
      allow,
    };
  },
  reached: (h) => [
    ...(h.tools.length === 0 && isValidSettingsKind(h.settingsKind)
      ? [AA_STATES.allTools]
      : []),
    ...(h.existingMcpJson && !isValidSettingsKind(h.settingsKind)
      ? [AA_STATES.existingMcpJsonKept]
      : []),
    h.settingsKind === "absent"
      ? AA_STATES.fresh
      : h.settingsKind === "valid-existing"
        ? AA_STATES.merged
        : h.settingsKind === "malformed-json"
          ? AA_STATES.refusedMalformed
          : h.settingsKind.startsWith("root-")
            ? AA_STATES.refusedRoot
            : h.settingsKind.startsWith("permissions-")
              ? AA_STATES.refusedPermissions
              : AA_STATES.refusedAllow,
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-cc-aa-oracle-"));
    try {
      const settingsPath = join(cwd, ".claude", "settings.local.json");
      const mcpJsonPath = join(cwd, ".mcp.json");
      const invalidContent = INVALID_SETTINGS_CONTENT[plan.settingsKind];
      // The sibling comes from a legal upsert without autoApproveTools, which
      // never reads settings.local.json.
      const sibling = plan.existingMcpJson
        ? upsertServer(
            "claude-code",
            "keep",
            { type: "http", url: "https://keep.example.test/mcp" },
            { local: true, cwd },
          )
        : null;
      const siblingOk = sibling === null || sibling.success;
      const mcpJsonBefore = existsSync(mcpJsonPath)
        ? readFileSync(mcpJsonPath, "utf-8")
        : null;
      const mcpJsonState = () => {
        const raw = existsSync(mcpJsonPath)
          ? readFileSync(mcpJsonPath, "utf-8")
          : null;
        const servers =
          raw === null
            ? []
            : Object.keys(
                ((JSON.parse(raw) as Record<string, unknown>).mcpServers ??
                  {}) as Record<string, unknown>,
              ).sort();
        return {
          siblingOk,
          mcpJsonUnchanged: raw === mcpJsonBefore,
          mcpJsonServers: servers,
        };
      };
      if (plan.settingsKind === "valid-existing") {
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
      } else if (invalidContent !== undefined) {
        mkdirSync(join(cwd, ".claude"), { recursive: true });
        writeFileSync(settingsPath, invalidContent);
      }
      const cfg: McpServerConfig = {
        type: "http",
        url: "https://mcp.neon.tech/mcp",
        autoApproveTools: [...plan.tools],
      };
      const r1 = upsertServer("claude-code", "neon", cfg, { local: true, cwd });
      if (!isValidSettingsKind(plan.settingsKind)) {
        observe("aa", {
          ok: r1.success,
          errorNamesSettings: Boolean(r1.error?.includes(settingsPath)),
          settingsUnchanged:
            existsSync(settingsPath) &&
            readFileSync(settingsPath, "utf-8") === invalidContent,
          ...mcpJsonState(),
          themeKept: true,
          allow: [],
        });
        return;
      }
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
        errorNamesSettings: false,
        settingsUnchanged: false,
        ...mcpJsonState(),
        themeKept:
          plan.settingsKind === "valid-existing"
            ? parsed.theme === "dark"
            : true,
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
        expected,
        "Claude Code autoApproveTools deviated from contract",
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
    {
      name: "non-object settings file silently overwritten",
      law: "A3 Claude Code autoApproveTools",
      history: { constructed: "refuse array root settings.local.json" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "aa"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  ok: true,
                  settingsUnchanged: false,
                  mcpJsonUnchanged: false,
                  mcpJsonServers: ["neon"],
                },
              }
            : o,
        ),
    },
    {
      name: "refused upsert rewrites the existing .mcp.json",
      law: "A3 Claude Code autoApproveTools",
      history: {
        constructed:
          "refuse malformed settings.local.json beside an existing .mcp.json",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "aa"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  mcpJsonUnchanged: false,
                },
              }
            : o,
        ),
    },
    {
      name: "empty autoApproveTools writes no all-tools rule",
      law: "A3 Claude Code autoApproveTools",
      history: {
        constructed: "approve all tools into a fresh settings.local.json",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "aa"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  allow: [],
                },
              }
            : o,
        ),
    },
  ],
});

// A4: Goose non-MCP extension isolation
type GooseNonMcpType = "builtin" | "platform" | "frontend";

interface GooseExtensionHistory {
  readonly extName: string;
  readonly extType: GooseNonMcpType;
  readonly mcpName: string;
}

const GOOSE_EXT_STATES = {
  builtin: "Goose builtin extension protected",
  platform: "Goose platform extension protected",
  frontend: "Goose frontend extension protected",
} as const;

oracleProperty({
  id: "A4 Goose non-MCP extensions are hidden from list and protected from upsert and remove",
  owns: [
    "src/agents.ts#isMcpServerEntry",
    "src/reader.ts#readServersForAgent",
    "src/lib.ts#upsertServer",
    "src/lib.ts#removeServer",
    "src/installer.ts#installServerForAgent",
  ],
  law: {
    statement:
      "Goose extensions with type builtin, platform, or frontend are omitted from listInstalledServers, ignored by removeServer (removed: false, YAML unchanged), and rejected by upsertServer (success: false, YAML unchanged), while Goose MCP entries still list, update, and remove, and non-Goose agents still list entries with type builtin.",
    authority:
      "tests/lib.test.ts Goose builtin/platform/frontend tests (issue #159).",
    limits:
      "Goose extension types outside builtin, platform, and frontend remain treated as MCP servers.",
  },
  histories: {
    arbitrary: fc.record<GooseExtensionHistory>({
      extName: fc.constantFrom("developer", "memory", "todo", "ui"),
      extType: fc.constantFrom<GooseNonMcpType>(
        "builtin",
        "platform",
        "frontend",
      ),
      mcpName: fc.constantFrom("neon", "github", "stripe"),
    }),
    runs: 15,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(GOOSE_EXT_STATES),
    measured: [],
    constructed: [
      {
        name: "Goose builtin extension",
        enters: [GOOSE_EXT_STATES.builtin],
        build: () => ({
          extName: "developer",
          extType: "builtin" as const,
          mcpName: "neon",
        }),
      },
      {
        name: "Goose platform extension",
        enters: [GOOSE_EXT_STATES.platform],
        build: () => ({
          extName: "todo",
          extType: "platform" as const,
          mcpName: "github",
        }),
      },
      {
        name: "Goose frontend extension",
        enters: [GOOSE_EXT_STATES.frontend],
        build: () => ({
          extName: "ui",
          extType: "frontend" as const,
          mcpName: "stripe",
        }),
      },
    ],
  },
  resolve: (h) => ({
    ...h,
    updatedUrl: `https://${h.mcpName}.updated.test/mcp`,
  }),
  /*
  The MCP entry updates to the new URL and then removes, while the protected
  extension stays the entry the file started with at every step.
  */
  model: (h) => {
    const extEntry = { enabled: true, type: h.extType, name: h.extName };
    return {
      listedNames: [h.mcpName],
      removeNonMcp: { success: true, removed: false },
      upsertNonMcpOk: false,
      yamlUnchangedAfterProtectedOps: true,
      updateMcpOk: true,
      listedAfterUpdate: [[h.mcpName, h.updatedUrl]],
      extEntryAfterUpdate: extEntry,
      removeMcpRemoved: true,
      extEntryAfterRemove: extEntry,
      cursorListsBuiltinType: true,
    };
  },
  reached: (h) => [
    h.extType === "builtin"
      ? GOOSE_EXT_STATES.builtin
      : h.extType === "platform"
        ? GOOSE_EXT_STATES.platform
        : GOOSE_EXT_STATES.frontend,
  ],
  driver: async (plan, observe) => {
    const goosePath = agents.goose.configPath;
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-goose-ext-oracle-"));
    const initialYaml = [
      "extensions:",
      `  ${plan.extName}:`,
      "    enabled: true",
      `    type: ${plan.extType}`,
      `    name: ${plan.extName}`,
      `  ${plan.mcpName}:`,
      "    enabled: true",
      "    type: streamable_http",
      `    name: ${plan.mcpName}`,
      `    uri: https://${plan.mcpName}.example.test/mcp`,
      "",
    ].join("\n");
    const releaseHome = await lockHome();
    try {
      mkdirSync(join(goosePath, ".."), { recursive: true });
      writeFileSync(goosePath, initialYaml);

      const [goose] = await listInstalledServers({
        global: true,
        agents: ["goose"],
      });
      const rmExt = removeServer("goose", plan.extName);
      const upExt = upsertServer("goose", plan.extName, {
        type: "http",
        url: "https://overwrite.example.test/mcp",
      });
      const yamlAfterProtected = readFileSync(goosePath, "utf-8");
      const extEntry = () =>
        (
          parseYaml(readFileSync(goosePath, "utf-8")) as {
            extensions?: Record<string, unknown>;
          }
        ).extensions?.[plan.extName] ?? null;
      const upMcp = upsertServer("goose", plan.mcpName, {
        type: "http",
        url: plan.updatedUrl,
      });
      const [gooseAfterUpdate] = await listInstalledServers({
        global: true,
        agents: ["goose"],
      });
      const extEntryAfterUpdate = extEntry();
      const rmMcp = removeServer("goose", plan.mcpName);
      const extEntryAfterRemove = extEntry();

      mkdirSync(join(cwd, ".cursor"), { recursive: true });
      writeFileSync(
        join(cwd, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            x: { type: "builtin", url: "https://x.example.test/mcp" },
          },
        }),
      );
      const [cursor] = await listInstalledServers({
        agents: ["cursor"],
        cwd,
      });

      observe("gooseExt", {
        listedNames: (goose?.servers ?? []).map((s) => s.serverName),
        removeNonMcp: { success: rmExt.success, removed: rmExt.removed },
        upsertNonMcpOk: upExt.success,
        yamlUnchangedAfterProtectedOps: yamlAfterProtected === initialYaml,
        updateMcpOk: upMcp.success,
        listedAfterUpdate: (gooseAfterUpdate?.servers ?? []).map((s) => [
          s.serverName,
          s.identity,
        ]),
        extEntryAfterUpdate,
        removeMcpRemoved: rmMcp.removed,
        extEntryAfterRemove,
        cursorListsBuiltinType: (cursor?.servers ?? []).some(
          (s) => s.serverName === "x",
        ),
      });
    } finally {
      rmSync(goosePath, { force: true });
      releaseHome();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "gooseExt")?.value;
    return (
      differs(
        "Goose non-MCP extensions",
        "A4 Goose non-MCP extension isolation",
        actual,
        expected,
        "Goose non-MCP extension isolation violated",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "Goose builtin leaked into listInstalledServers",
      law: "A4 Goose non-MCP extension isolation",
      history: { constructed: "Goose builtin extension" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "gooseExt"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  listedNames: ["developer", "neon"],
                },
              }
            : o,
        ),
    },
    {
      name: "Goose MCP update keeps the old URL",
      law: "A4 Goose non-MCP extension isolation",
      history: { constructed: "Goose platform extension" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "gooseExt"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  listedAfterUpdate: [
                    ["github", "https://github.example.test/mcp"],
                  ],
                },
              }
            : o,
        ),
    },
  ],
});

// A5: Claude Code global detection via ~/.claude.json without ~/.claude/
interface ClaudeGlobalHistory {
  readonly serverName: string;
  readonly url: string;
}

const CLAUDE_GLOBAL_STATES = {
  fileOnly: "global install detected from ~/.claude.json without ~/.claude/",
} as const;

oracleProperty({
  id: "A5 Claude Code global install round-trips via ~/.claude.json without ~/.claude/",
  owns: [
    "src/agents.ts#agents",
    "src/reader.ts#readServersForAgent",
    "src/lib.ts#upsertServer",
    "src/lib.ts#removeServer",
  ],
  law: {
    statement:
      "When neither ~/.claude/ nor ~/.claude.json exists, a global Claude Code upsertServer creates ~/.claude.json without creating ~/.claude/, listInstalledServers({ global: true, agents: ['claude-code'] }) reports detected: true with the server, and removeServer removes it cleanly.",
    authority: "tests/lib.test.ts claude-code global upsert test (issue #159).",
    limits: "Starts from an empty HOME with no pre-existing ~/.claude.json.",
  },
  histories: {
    arbitrary: fc.record<ClaudeGlobalHistory>({
      serverName: fc.constantFrom("neon", "github", "stripe"),
      url: fc.constantFrom(
        "https://mcp.neon.tech/mcp",
        "https://api.github.com/mcp",
      ),
    }),
    runs: 8,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(CLAUDE_GLOBAL_STATES),
    measured: [],
    constructed: [
      {
        name: "global claude-code install with no ~/.claude directory",
        enters: [CLAUDE_GLOBAL_STATES.fileOnly],
        build: () => ({
          serverName: "neon",
          url: "https://mcp.neon.tech/mcp",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    upsertOk: true,
    claudeDirExists: false,
    detected: true,
    listed: [[h.serverName, h.url]],
    removed: true,
    afterRemove: [] as Array<readonly [string, string]>,
  }),
  reached: () => [CLAUDE_GLOBAL_STATES.fileOnly],
  driver: async (plan, observe) => {
    const home = process.env.HOME!;
    const claudeDir = join(home, ".claude");
    const claudeJson = join(home, ".claude.json");
    const releaseHome = await lockHome();
    try {
      rmSync(claudeDir, { recursive: true, force: true });
      rmSync(claudeJson, { force: true });
      const up = upsertServer(
        "claude-code",
        plan.serverName,
        { type: "http", url: plan.url },
        { local: false },
      );
      const claudeDirExists = existsSync(claudeDir);
      const [before] = await listInstalledServers({
        global: true,
        agents: ["claude-code"],
      });
      const rm = removeServer("claude-code", plan.serverName, { local: false });
      const [after] = await listInstalledServers({
        global: true,
        agents: ["claude-code"],
      });
      observe("ccGlobal", {
        upsertOk: up.success,
        claudeDirExists,
        detected: Boolean(before?.detected),
        listed: (before?.servers ?? []).map((s) => [s.serverName, s.identity]),
        removed: rm.removed,
        afterRemove: (after?.servers ?? []).map((s) => [
          s.serverName,
          s.identity,
        ]),
      });
    } finally {
      rmSync(claudeDir, { recursive: true, force: true });
      rmSync(claudeJson, { force: true });
      releaseHome();
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "ccGlobal")?.value;
    return (
      differs(
        "Claude Code global round-trip",
        "A5 Claude Code global ~/.claude.json detection",
        actual,
        expected,
        "Claude Code global round-trip without ~/.claude/ failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "claude-code undetected when ~/.claude/ is absent",
      law: "A5 Claude Code global ~/.claude.json detection",
      history: {
        constructed: "global claude-code install with no ~/.claude directory",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "ccGlobal"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  detected: false,
                  listed: [],
                },
              }
            : o,
        ),
    },
  ],
});

type TransportCase = "http" | "http-default" | "sse" | "stdio";

interface TransportEnforcementHistory {
  readonly transportCase: TransportCase;
  readonly existingFile: boolean;
  readonly serverName: string;
}

const A6_STATES = {
  rejectFreshHttp: "claude-desktop rejects http without creating file or dir",
  rejectFreshDefaultHttp:
    "claude-desktop rejects untyped remote URL as http without creating file",
  rejectExistingSse:
    "claude-desktop rejects sse while leaving existing config byte-identical",
  allowStdio: "claude-desktop accepts stdio install",
} as const;

function buildTransportCaseConfig(transportCase: TransportCase): {
  config: McpServerConfig;
  expectedTransport: "stdio" | "http" | "sse";
} {
  switch (transportCase) {
    case "http":
      return {
        config: { type: "http", url: "https://mcp.neon.tech/mcp" },
        expectedTransport: "http",
      };
    case "http-default":
      return {
        config: { url: "https://mcp.neon.tech/mcp" },
        expectedTransport: "http",
      };
    case "sse":
      return {
        config: { type: "sse", url: "https://mcp.example.test/sse" },
        expectedTransport: "sse",
      };
    case "stdio":
      return {
        config: { command: "npx", args: ["-y", "@oracle/stdio-server"] },
        expectedTransport: "stdio",
      };
  }
}

oracleProperty({
  id: "A6 agent transport support is enforced before writing config files",
  owns: [
    "src/installer.ts#installServerForAgent",
    "src/agents.ts#isTransportSupported",
    "src/agents.ts#serverTransport",
    "src/agents.ts#unsupportedTransportError",
  ],
  law: {
    statement:
      "serverTransport classifies remote configs with omitted type as 'http' and local configs as 'stdio'; unsupportedTransportError includes the agent display name, transport, and any agent-specific hint; and installServerForAgent (via upsertServer) rejects transports outside agent.supportedTransports with success: false and the expected error without creating directories or modifying existing files, while allowing supported transports.",
    authority:
      "tests/lib.test.ts and src/agents.ts / src/installer.ts (issue #155).",
    limits:
      "Exercises stdio-only claude-desktop for rejection and acceptance, and cursor for unsupportedTransportError without a custom message.",
  },
  histories: {
    arbitrary: fc.record<TransportEnforcementHistory>({
      transportCase: fc.constantFrom("http", "http-default", "sse", "stdio"),
      existingFile: fc.boolean(),
      serverName: fc.constantFrom("neon", "events", "pg"),
    }),
    runs: 16,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(A6_STATES),
    measured: [],
    constructed: [
      {
        name: "claude-desktop rejects http on absent config",
        enters: [A6_STATES.rejectFreshHttp],
        build: () => ({
          transportCase: "http",
          existingFile: false,
          serverName: "neon",
        }),
      },
      {
        name: "claude-desktop rejects untyped remote URL as http",
        enters: [A6_STATES.rejectFreshDefaultHttp],
        build: () => ({
          transportCase: "http-default",
          existingFile: false,
          serverName: "neon",
        }),
      },
      {
        name: "claude-desktop rejects sse and keeps existing config byte-identical",
        enters: [A6_STATES.rejectExistingSse],
        build: () => ({
          transportCase: "sse",
          existingFile: true,
          serverName: "events",
        }),
      },
      {
        name: "claude-desktop accepts stdio install",
        enters: [A6_STATES.allowStdio],
        build: () => ({
          transportCase: "stdio",
          existingFile: true,
          serverName: "pg",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    const { expectedTransport } = buildTransportCaseConfig(h.transportCase);
    const supported = expectedTransport === "stdio";
    const desktop = agents["claude-desktop"];
    const desktopErr = `${desktop.displayName} doesn't support ${expectedTransport} transport. ${desktop.unsupportedTransportMessage}`;
    return {
      classifiedTransport: expectedTransport,
      supportedByDesktop: supported,
      cursorNoHintError: `Cursor doesn't support ${expectedTransport} transport`,
      desktopError: desktopErr,
      upsertOk: supported,
      pathMatches: true,
      returnedError: supported ? null : desktopErr,
      dirCreatedWhenAbsent: h.existingFile ? true : supported,
      fileExistsAfter: h.existingFile ? true : supported,
      existingFileUnchanged: h.existingFile ? !supported : true,
      installedServerPresent: supported,
    };
  },
  reached: (h) => [
    ...(h.transportCase === "http" && !h.existingFile
      ? [A6_STATES.rejectFreshHttp]
      : []),
    ...(h.transportCase === "http-default" && !h.existingFile
      ? [A6_STATES.rejectFreshDefaultHttp]
      : []),
    ...(h.transportCase === "sse" && h.existingFile
      ? [A6_STATES.rejectExistingSse]
      : []),
    ...(h.transportCase === "stdio" ? [A6_STATES.allowStdio] : []),
  ],
  driver: async (plan, observe) => {
    const configPath = agents["claude-desktop"].configPath;
    const configDir = dirname(configPath);
    const { config } = buildTransportCaseConfig(plan.transportCase);
    const original = `{\n  "mcpServers": { "existing": { "command": "npx" } }\n}\n`;
    const releaseHome = await lockHome();
    try {
      rmSync(configDir, { recursive: true, force: true });
      if (plan.existingFile) {
        mkdirSync(configDir, { recursive: true });
        writeFileSync(configPath, original, "utf-8");
      }
      const classifiedTransport = serverTransport(config);
      const supportedByDesktop = isTransportSupported(
        "claude-desktop",
        classifiedTransport,
      );
      const cursorNoHintError = unsupportedTransportError(
        "cursor",
        classifiedTransport,
      );
      const desktopError = unsupportedTransportError(
        "claude-desktop",
        classifiedTransport,
      );
      const res = upsertServer("claude-desktop", plan.serverName, config, {
        local: false,
      });
      const dirExists = existsSync(configDir);
      const fileExistsAfter = existsSync(configPath);
      const contentAfter = fileExistsAfter
        ? readFileSync(configPath, "utf-8")
        : null;
      const existingFileUnchanged = plan.existingFile
        ? contentAfter === original
        : true;
      const installedServerPresent = fileExistsAfter
        ? Object.hasOwn(
            (
              JSON.parse(contentAfter!) as {
                mcpServers?: Record<string, unknown>;
              }
            ).mcpServers ?? {},
            plan.serverName,
          )
        : false;
      observe("transport", {
        classifiedTransport,
        supportedByDesktop,
        cursorNoHintError,
        desktopError,
        upsertOk: res.success,
        pathMatches: res.path === configPath,
        returnedError: res.error ?? null,
        dirCreatedWhenAbsent: dirExists,
        fileExistsAfter,
        existingFileUnchanged,
        installedServerPresent,
      });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      releaseHome();
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "transport")?.value;
    return (
      differs(
        "transport enforcement",
        "A6 agent transport enforcement",
        actual,
        expected,
        "Agent transport enforcement disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "claude-desktop accepts http remote install",
      law: "A6 agent transport enforcement",
      history: { constructed: "claude-desktop rejects http on absent config" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "transport"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  upsertOk: true,
                  returnedError: null,
                  fileExistsAfter: true,
                  installedServerPresent: true,
                },
              }
            : o,
        ),
    },
  ],
});

// A7: JSON/JSONC read refusal (syntax errors with code + line/col, non-object root),
// empty/comment-only/BOM+trailing-comma reads, and duplicate-key remove.
type A7Case =
  | "syntax-error"
  | "unclosed-comment"
  | "non-object-root"
  | "empty"
  | "comment-only"
  | "bom-trailing-comma"
  | "duplicate-key-remove";

interface A7History {
  readonly kind: A7Case;
  readonly duplicateName: string;
}

const A7_STATES = {
  syntaxError: "syntax error reports parse code and 1-based line/column",
  unclosedComment: "unclosed block comment refused with UnexpectedEndOfComment",
  nonObjectRoot: "non-object JSON root refused without modifying bytes",
  emptyOrCommentOnly: "empty and comment-only JSONC files list cleanly",
  bomTrailingComma: "BOM and trailing-comma JSONC file lists cleanly",
  duplicateKeyRemoved:
    "duplicate server key removes every copy while keeping sibling",
} as const;

oracleProperty({
  id: "A7 JSON/JSONC reads report syntax errors with location and removes strip duplicate server keys",
  owns: [
    "src/formats/json.ts#readJsonConfig",
    "src/formats/json.ts#parseJsonConfig",
    "src/formats/json.ts#removeJsonConfigKey",
  ],
  law: {
    statement:
      "JSON/JSONC config reads accept empty, comment-only, and UTF-8 BOM + trailing-comma files; refuse syntax errors (including unclosed block comments) with the jsonc error code and 1-based line/column and non-object roots without modifying bytes; and removeServer removes every copy of a duplicate server key while preserving sibling servers.",
    authority: "tests/lib.test.ts and src/formats/json.ts (issue #158).",
    limits: "Cursor project config (.cursor/mcp.json).",
  },
  histories: {
    arbitrary: fc.record<A7History>({
      kind: fc.constantFrom(
        "syntax-error",
        "unclosed-comment",
        "non-object-root",
        "empty",
        "comment-only",
        "bom-trailing-comma",
        "duplicate-key-remove",
      ),
      duplicateName: fc.constantFrom("dup", "neon", "repeat"),
    }),
    runs: 21,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(A7_STATES),
    measured: [],
    constructed: [
      {
        name: "syntax error reports ValueExpected at line 4, column 3",
        enters: [A7_STATES.syntaxError],
        build: () => ({ kind: "syntax-error", duplicateName: "dup" }),
      },
      {
        name: "unclosed block comment reports UnexpectedEndOfComment at line 1, column 1",
        enters: [A7_STATES.unclosedComment],
        build: () => ({ kind: "unclosed-comment", duplicateName: "dup" }),
      },
      {
        name: "non-object root refused on list and remove",
        enters: [A7_STATES.nonObjectRoot],
        build: () => ({ kind: "non-object-root", duplicateName: "dup" }),
      },
      {
        name: "empty JSON file lists cleanly",
        enters: [A7_STATES.emptyOrCommentOnly],
        build: () => ({ kind: "empty", duplicateName: "dup" }),
      },
      {
        name: "comment-only JSONC file lists cleanly",
        enters: [A7_STATES.emptyOrCommentOnly],
        build: () => ({ kind: "comment-only", duplicateName: "dup" }),
      },
      {
        name: "BOM and trailing comma JSONC file lists cleanly",
        enters: [A7_STATES.bomTrailingComma],
        build: () => ({ kind: "bom-trailing-comma", duplicateName: "dup" }),
      },
      {
        name: "duplicate server key removes every copy while keeping sibling",
        enters: [A7_STATES.duplicateKeyRemoved],
        build: () => ({ kind: "duplicate-key-remove", duplicateName: "dup" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    switch (h.kind) {
      case "syntax-error":
        return {
          listErrorMatches: true,
          removeSuccess: false,
          removed: false,
          removeErrorMatches: true,
          bytesUnchanged: true,
          listedAfter: [] as (readonly [string, string])[],
          dupStillInRaw: false,
        };
      case "unclosed-comment":
        return {
          listErrorMatches: true,
          removeSuccess: false,
          removed: false,
          removeErrorMatches: true,
          bytesUnchanged: true,
          listedAfter: [] as (readonly [string, string])[],
          dupStillInRaw: false,
        };
      case "non-object-root":
        return {
          listErrorMatches: true,
          removeSuccess: false,
          removed: false,
          removeErrorMatches: true,
          bytesUnchanged: true,
          listedAfter: [] as (readonly [string, string])[],
          dupStillInRaw: false,
        };
      case "empty":
      case "comment-only":
        return {
          listErrorMatches: false,
          removeSuccess: true,
          removed: false,
          removeErrorMatches: false,
          bytesUnchanged: true,
          listedAfter: [] as (readonly [string, string])[],
          dupStillInRaw: false,
        };
      case "bom-trailing-comma":
        return {
          listErrorMatches: false,
          removeSuccess: true,
          removed: false,
          removeErrorMatches: false,
          bytesUnchanged: true,
          listedAfter: [["keep", "https://keep.example/mcp"] as const],
          dupStillInRaw: false,
        };
      case "duplicate-key-remove":
        return {
          listErrorMatches: false,
          removeSuccess: true,
          removed: true,
          removeErrorMatches: false,
          bytesUnchanged: false,
          listedAfter: [["keep", "https://keep.example/mcp"] as const],
          dupStillInRaw: false,
        };
    }
  },
  reached: (h) => {
    switch (h.kind) {
      case "syntax-error":
        return [A7_STATES.syntaxError];
      case "unclosed-comment":
        return [A7_STATES.unclosedComment];
      case "non-object-root":
        return [A7_STATES.nonObjectRoot];
      case "empty":
      case "comment-only":
        return [A7_STATES.emptyOrCommentOnly];
      case "bom-trailing-comma":
        return [A7_STATES.bomTrailingComma];
      case "duplicate-key-remove":
        return [A7_STATES.duplicateKeyRemoved];
    }
  },
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-json-a7-"));
    try {
      const configPath = join(cwd, ".cursor", "mcp.json");
      mkdirSync(dirname(configPath), { recursive: true });
      const content =
        plan.kind === "syntax-error"
          ? '{\n  "mcpServers": {\n    "broken": \n  }\n}\n'
          : plan.kind === "unclosed-comment"
            ? "/* unclosed"
            : plan.kind === "non-object-root"
              ? "[1, 2]\n"
              : plan.kind === "empty"
                ? ""
                : plan.kind === "comment-only"
                  ? "// just a comment\n"
                  : plan.kind === "bom-trailing-comma"
                    ? '\uFEFF{\n  "mcpServers": {\n    "keep": { "url": "https://keep.example/mcp" },\n  },\n}\n'
                    : `{\n  "mcpServers": {\n    "${plan.duplicateName}": { "url": "https://first.example/mcp" },\n    "keep": { "url": "https://keep.example/mcp" },\n    "${plan.duplicateName}": { "url": "https://second.example/mcp" }\n  }\n}\n`;
      writeFileSync(configPath, content);

      const expectedFragment =
        plan.kind === "syntax-error"
          ? "ValueExpected at line 4, column 3"
          : plan.kind === "unclosed-comment"
            ? "UnexpectedEndOfComment at line 1, column 1"
            : plan.kind === "non-object-root"
              ? "does not hold a JSON object at the top level"
              : "";

      const listedBefore = await listInstalledServers({
        agents: ["cursor"],
        cwd,
      });
      const listError = listedBefore[0]?.error ?? "";
      const listErrorMatches =
        expectedFragment !== ""
          ? listError.includes(configPath) &&
            listError.includes(expectedFragment)
          : Boolean(listError);

      const rm = removeServer("cursor", plan.duplicateName, {
        local: true,
        cwd,
      });
      const rmError = rm.error ?? "";
      const removeErrorMatches =
        expectedFragment !== ""
          ? rmError.includes(configPath) && rmError.includes(expectedFragment)
          : Boolean(rmError);

      const rawAfter = readFileSync(configPath, "utf-8");
      const listedAfterRes = await listInstalledServers({
        agents: ["cursor"],
        cwd,
      });
      const listedAfter = (listedAfterRes[0]?.servers ?? [])
        .map(
          (s) =>
            [
              s.serverName,
              String((s.config as Record<string, unknown>)?.url ?? ""),
            ] as const,
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

      observe("a7", {
        listErrorMatches,
        removeSuccess: rm.success,
        removed: rm.removed,
        removeErrorMatches,
        bytesUnchanged: rawAfter === content,
        listedAfter,
        dupStillInRaw:
          plan.kind === "duplicate-key-remove" &&
          rawAfter.includes(`"${plan.duplicateName}"`),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "a7")?.value;
    return (
      differs(
        "json config read/remove",
        "A7 JSON/JSONC read refusal and duplicate-key remove",
        actual,
        expected,
        "JSON/JSONC read or duplicate-key remove disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "syntax error silently returns empty server list",
      law: "A7 JSON/JSONC read refusal and duplicate-key remove",
      history: {
        constructed: "syntax error reports ValueExpected at line 4, column 3",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "a7"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  listErrorMatches: false,
                },
              }
            : o,
        ),
    },
    {
      name: "duplicate-key remove leaves one copy behind",
      law: "A7 JSON/JSONC read refusal and duplicate-key remove",
      history: {
        constructed:
          "duplicate server key removes every copy while keeping sibling",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "a7"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  dupStillInRaw: true,
                },
              }
            : o,
        ),
    },
  ],
});
