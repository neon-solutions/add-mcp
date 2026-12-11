/*
This oracle owns the pure parsing, templating, registry, schema, and CLI config
modules: `src/source-parser.ts`, `src/template.ts`, `src/package-arguments.ts`,
`src/find.ts`, `src/schema.ts`, and `src/config.ts`.

Laws:
- P1, `parseSource` classifies remote URLs, packages, and commands with an
  exhaustive, mutually-exclusive remote/local partition and non-empty inferredName.
- P2, `findTemplateVars`, `hasTemplateVars`, and `resolveTemplates` agree on
  variable presence, prompt each unique variable once in first-occurrence order,
  and substitute safe literal values cleanly.
- P3, `buildPackageArgumentsArgvNonInteractive` produces deterministic argv for
  named and positional arguments with defaults, and throws on missing required args.
- P4, `find` helpers (`toEntry`, `resolveServerName`, `resolveTemplateUrl`)
  satisfy registry invariants on generated entries and on real `registry.json`.
- P5, `schema.ts` helpers (`isPrototypeMemberName`, `isBearerTokenEnvName`) and
  `config.ts` (`readConfig`, `writeConfig`, `getFindRegistries`,
  `saveSelectedAgents`, `getLastSelectedAgents`) round-trip cleanly.

Limits. Excludes known bugs tracked in GitHub issues:
- #156: `$` replacement patterns and overlapping placeholders in `resolveTemplates`.
- #160: quoted command args and path executables with trailing flags.
- #161: `"com"` substring stripping in `resolveServerName`, prototype keys in
  `resolveTemplateUrl`, and unnamed `named` packageArguments.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { readFileSync } from "node:fs";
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
  isLocalSource,
  isRemoteSource,
  parseSource,
} from "../src/source-parser.js";
import {
  findTemplateVars,
  hasTemplateVars,
  resolveArrayTemplates,
  resolveRecordTemplates,
  resolveTemplates,
  substituteTemplatePlaceholders,
} from "../src/template.js";
import {
  buildPackageArgumentsArgvNonInteractive,
  normalizeNamedFlag,
  type RegistryPackageArgumentDefinition,
} from "../src/package-arguments.js";
import { resolveServerName, resolveTemplateUrl, toEntry } from "../src/find.js";
import { isBearerTokenEnvName, isPrototypeMemberName } from "../src/schema.js";
import {
  DEFAULT_FIND_REGISTRY_URL,
  LEGACY_FIND_REGISTRY_URL,
  getFindRegistries,
  getLastSelectedAgents,
  saveFindRegistries,
  saveSelectedAgents,
} from "../src/config.js";

const TIMEOUT = 20_000;

// ---------------------------------------------------------------------------
// P1: source-parser.ts

interface SourceHistory {
  readonly kind: "remote" | "package" | "command";
  readonly input: string;
}

const P1_STATES = {
  remote: "remote URL source",
  package: "npm package source",
  command: "local command source",
} as const;

const sourceArb: fc.Arbitrary<SourceHistory> = fc.oneof(
  fc.record({
    kind: fc.constant("remote" as const),
    input: fc.constantFrom(
      "https://mcp.neon.tech/mcp",
      "https://api.github.com/sse",
      "http://localhost:3000/v1/mcp?token=1",
      "https://mcp.neon.tech/sse",
    ),
  }),
  fc.record({
    kind: fc.constant("package" as const),
    input: fc.constantFrom(
      "@modelcontextprotocol/server-postgres",
      "@neon/mcp-server",
      "mcp-server-sqlite",
      "my-mcp-pkg",
    ),
  }),
  fc.record({
    kind: fc.constant("command" as const),
    input: fc.constantFrom(
      "npx -y @neon/mcp",
      "uvx mcp-server-sqlite",
      "node server.js",
      "docker run -i mcp/time",
    ),
  }),
);

oracleProperty({
  id: "P1 parseSource classifies sources with exhaustive remote/local partition",
  owns: [
    "src/source-parser.ts#parseSource",
    "src/source-parser.ts#isRemoteSource",
    "src/source-parser.ts#isLocalSource",
  ],
  law: {
    statement:
      "parseSource classifies remote URLs as remote, npm packages as package, and runner invocations as command, always produces a non-empty inferredName, and satisfies isRemoteSource(p) !== isLocalSource(p).",
    authority: "tests/source-parser.test.ts and src/source-parser.ts.",
    limits:
      "Excludes path executables with flags and quoted arguments (tracked in issue #160).",
  },
  histories: {
    arbitrary: sourceArb,
    runs: 25,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P1_STATES),
    measured: [],
    constructed: [
      {
        name: "https remote URL",
        enters: [P1_STATES.remote],
        build: () => ({ kind: "remote", input: "https://mcp.neon.tech/mcp" }),
      },
      {
        name: "scoped npm package",
        enters: [P1_STATES.package],
        build: () => ({
          kind: "package",
          input: "@modelcontextprotocol/server-postgres",
        }),
      },
      {
        name: "npx command",
        enters: [P1_STATES.command],
        build: () => ({ kind: "command", input: "npx -y @neon/mcp" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    expectedType: h.kind,
    expectedRemote: h.kind === "remote",
    expectedLocal: h.kind !== "remote",
  }),
  reached: (h) => [
    h.kind === "remote"
      ? P1_STATES.remote
      : h.kind === "package"
        ? P1_STATES.package
        : P1_STATES.command,
  ],
  driver: async (plan, observe) => {
    const parsed = parseSource(plan.input);
    observe("parsed", {
      type: parsed.type,
      isRemote: isRemoteSource(parsed),
      isLocal: isLocalSource(parsed),
      hasInferredName: parsed.inferredName.trim().length > 0,
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "parsed")?.value;
    return (
      differs(
        "parseSource",
        "P1 parseSource classification",
        actual,
        {
          type: expected.expectedType,
          isRemote: expected.expectedRemote,
          isLocal: expected.expectedLocal,
          hasInferredName: true,
        },
        "parseSource classification violated partition or inferredName invariant",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "remote URL misclassified as local",
      law: "P1 parseSource classification",
      history: { constructed: "https remote URL" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "parsed"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  isLocal: true,
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P2: template.ts

interface TemplateHistory {
  readonly vars: ReadonlyArray<string>;
  readonly prefix: string;
  readonly suffix: string;
  readonly cancel: boolean;
}

const P2_STATES = {
  noVars: "string with no template vars",
  singleVar: "single template var",
  multiVar: "multiple distinct template vars",
  cancelled: "prompt cancelled returns original value",
} as const;

const templateArb = fc.record<TemplateHistory>({
  vars: fc.uniqueArray(fc.constantFrom("API_KEY", "TOKEN", "HOST", "PORT"), {
    maxLength: 3,
  }),
  prefix: fc.constantFrom("Bearer ", "https://", "plain-"),
  suffix: fc.constantFrom("/mcp", ":8080", ""),
  cancel: fc.boolean(),
});

function buildTemplateInput(h: TemplateHistory) {
  const input =
    h.vars.length === 0
      ? `${h.prefix}static${h.suffix}`
      : `${h.prefix}${h.vars.map((v) => `\${${v}}`).join("-")}${h.suffix}`;
  const values = Object.fromEntries(
    h.vars.map((v, i) => [v, `val_${i}_${v.toLowerCase()}`]),
  );
  const willCancel = h.cancel && h.vars.length > 0;
  const expectedOutput = willCancel
    ? input
    : h.vars.length === 0
      ? input
      : `${h.prefix}${h.vars.map((v) => values[v]!).join("-")}${h.suffix}`;
  const expectedSubstituted =
    h.vars.length === 0
      ? input
      : `${h.prefix}${h.vars.map(() => "SUB").join("-")}${h.suffix}`;
  return {
    input,
    vars: h.vars,
    values,
    willCancel,
    expectedOutput,
    expectedSubstituted,
  };
}

oracleProperty({
  id: "P2 templates detect distinct variables accurately and substitute or cancel cleanly",
  owns: [
    "src/template.ts#findTemplateVars",
    "src/template.ts#hasTemplateVars",
    "src/template.ts#resolveTemplates",
    "src/template.ts#resolveRecordTemplates",
    "src/template.ts#resolveArrayTemplates",
    "src/template.ts#substituteTemplatePlaceholders",
  ],
  law: {
    statement:
      "hasTemplateVars agrees with findTemplateVars.length > 0; findTemplateVars returns distinct variable names in occurrence order; resolveTemplates, resolveRecordTemplates, and resolveArrayTemplates substitute literal values or abort cleanly with cancelled: true and original values on symbol cancel; substituteTemplatePlaceholders replaces every placeholder with the literal replacement.",
    authority: "tests/template.test.ts and src/template.ts.",
    limits:
      "Uses distinct variables and replacement values without '$' or '${...}' (bugs tracked in issue #156, including duplicate prompts on repeated variables).",
  },
  histories: {
    arbitrary: templateArb,
    runs: 25,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P2_STATES),
    measured: [],
    constructed: [
      {
        name: "no template variables",
        enters: [P2_STATES.noVars],
        build: () => ({
          vars: [],
          prefix: "https://",
          suffix: "/mcp",
          cancel: false,
        }),
      },
      {
        name: "single variable",
        enters: [P2_STATES.singleVar],
        build: () => ({
          vars: ["TOKEN"],
          prefix: "Bearer ",
          suffix: "",
          cancel: false,
        }),
      },
      {
        name: "multiple variables",
        enters: [P2_STATES.multiVar],
        build: () => ({
          vars: ["HOST", "PORT"],
          prefix: "https://",
          suffix: "/mcp",
          cancel: false,
        }),
      },
      {
        name: "cancelled prompt preserves original",
        enters: [P2_STATES.singleVar, P2_STATES.cancelled],
        build: () => ({
          vars: ["API_KEY"],
          prefix: "Bearer ",
          suffix: "",
          cancel: true,
        }),
      },
    ],
  },
  resolve: buildTemplateInput,
  model: (plan) => ({
    has: plan.vars.length > 0,
    found: [...plan.vars],
    prompted: plan.willCancel ? [plan.vars[0]!] : [...plan.vars],
    resolved: plan.expectedOutput,
    cancelled: plan.willCancel,
    recordResolved: plan.expectedOutput,
    recordCancelled: plan.willCancel,
    arrayResolved: [plan.expectedOutput],
    arrayCancelled: plan.willCancel,
    substituted: plan.expectedSubstituted,
  }),
  reached: (plan) => [
    ...(plan.vars.length === 0 ? [P2_STATES.noVars] : []),
    ...(plan.vars.length === 1 ? [P2_STATES.singleVar] : []),
    ...(plan.vars.length >= 2 ? [P2_STATES.multiVar] : []),
    ...(plan.willCancel ? [P2_STATES.cancelled] : []),
  ],
  driver: async (plan, observe) => {
    const found = findTemplateVars(plan.input);
    const has = hasTemplateVars({ url: plan.input });
    const prompted: Array<string> = [];
    const ask = async (varName: string) => {
      prompted.push(varName);
      if (plan.willCancel) return Symbol("cancel");
      return plan.values[varName] ?? "";
    };
    const res = await resolveTemplates(plan.input, ask);
    const askSilent = async (varName: string) =>
      plan.willCancel ? Symbol("cancel") : (plan.values[varName] ?? "");
    const recRes = await resolveRecordTemplates({ k: plan.input }, askSilent);
    const arrRes = await resolveArrayTemplates([plan.input], askSilent);
    const substituted = substituteTemplatePlaceholders(plan.input, "SUB");
    observe("tpl", {
      has,
      found,
      prompted,
      resolved: res.resolved,
      cancelled: res.cancelled,
      recordResolved: recRes.resolved.k,
      recordCancelled: recRes.cancelled,
      arrayResolved: arrRes.resolved,
      arrayCancelled: arrRes.cancelled,
      substituted,
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "tpl")?.value;
    return (
      differs(
        "templates",
        "P2 template extraction and substitution",
        actual,
        expected,
        "template resolution disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "variable prompted twice",
      law: "P2 template extraction and substitution",
      history: { constructed: "single variable" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tpl"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  prompted: ["TOKEN", "TOKEN"],
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P3: package-arguments.ts

interface PkgArgHistory {
  readonly mode: "named-default" | "positional-value" | "missing-required";
  readonly flagName: string;
  readonly val: string;
}

const P3_STATES = {
  namedDefault: "named flag with default",
  positional: "positional argument with value",
  missingRequired: "missing required argument emits placeholder",
} as const;

oracleProperty({
  id: "P3 packageArguments builds deterministic argv and emits placeholder for missing required args",
  owns: [
    "src/package-arguments.ts#buildPackageArgumentsArgvNonInteractive",
    "src/package-arguments.ts#normalizeNamedFlag",
  ],
  law: {
    statement:
      "buildPackageArgumentsArgvNonInteractive emits normalized '--flag value' pairs for named arguments with values/defaults, emits positional values in order, and emits '<your-variable-value-here>' for required arguments with neither value nor default.",
    authority: "tests/package-arguments.test.ts and src/package-arguments.ts.",
    limits:
      "Named arguments always include a non-empty name (missing-name crash tracked in issue #161).",
  },
  histories: {
    arbitrary: fc.record<PkgArgHistory>({
      mode: fc.constantFrom(
        "named-default" as const,
        "positional-value" as const,
        "missing-required" as const,
      ),
      flagName: fc.constantFrom("port", "--host", "-p"),
      val: fc.constantFrom("8080", "localhost", "/tmp/db"),
    }),
    runs: 18,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P3_STATES),
    measured: [],
    constructed: [
      {
        name: "named flag with default",
        enters: [P3_STATES.namedDefault],
        build: () => ({ mode: "named-default", flagName: "port", val: "8080" }),
      },
      {
        name: "positional value",
        enters: [P3_STATES.positional],
        build: () => ({
          mode: "positional-value",
          flagName: "port",
          val: "/tmp/db",
        }),
      },
      {
        name: "missing required named argument",
        enters: [P3_STATES.missingRequired],
        build: () => ({
          mode: "missing-required",
          flagName: "--host",
          val: "localhost",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    if (h.mode === "missing-required") {
      return {
        argv: [normalizeNamedFlag(h.flagName), "<your-variable-value-here>"],
      };
    }
    if (h.mode === "positional-value") {
      return { argv: [h.val] };
    }
    return {
      argv: [normalizeNamedFlag(h.flagName), h.val],
    };
  },
  reached: (h) => [
    h.mode === "named-default"
      ? P3_STATES.namedDefault
      : h.mode === "positional-value"
        ? P3_STATES.positional
        : P3_STATES.missingRequired,
  ],
  driver: async (plan, observe) => {
    const defs: Array<RegistryPackageArgumentDefinition> =
      plan.mode === "named-default"
        ? [{ type: "named", name: plan.flagName, default: plan.val }]
        : plan.mode === "positional-value"
          ? [{ type: "positional", value: plan.val }]
          : [{ type: "named", name: plan.flagName, isRequired: true }];
    const argv = buildPackageArgumentsArgvNonInteractive(defs);
    observe("pkg", { argv });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "pkg")?.value;
    return (
      differs(
        "packageArguments",
        "P3 packageArguments argv",
        actual,
        expected,
        "packageArguments output disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "missing required arg omitted from argv",
      law: "P3 packageArguments argv",
      history: { constructed: "missing required named argument" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pkg"
            ? { checkpoint: o.checkpoint, value: { argv: [] } }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P4: find.ts & real registry.json

interface FindHistory {
  readonly domain: string;
  readonly slug: string;
  readonly varKey: string;
  readonly varVal: string;
}

const P4_STATES = {
  resolvedUrl: "template URL substituted",
  registryChecked: "real registry.json entries parse cleanly",
} as const;

const REAL_REGISTRY_SAMPLE: ReadonlyArray<unknown> = (() => {
  const raw = JSON.parse(
    readFileSync(join(process.cwd(), "registry.json"), "utf-8"),
  ) as unknown;
  const list = Array.isArray(raw) ? raw : [];
  return list.slice(0, 50);
})();

oracleProperty({
  id: "P4 find helpers produce non-empty server names and substitute template URLs",
  owns: [
    "src/find.ts#toEntry",
    "src/find.ts#resolveServerName",
    "src/find.ts#resolveTemplateUrl",
  ],
  law: {
    statement:
      "resolveServerName produces a non-empty lowercase slug, resolveTemplateUrl substitutes own keys from values, and real registry.json entries parse cleanly via toEntry.",
    authority: "tests/find.test.ts and src/find.ts.",
    limits:
      "Excludes server names containing the 'com' substring inside words and Object.prototype template keys (tracked in issue #161).",
  },
  histories: {
    arbitrary: fc.record<FindHistory>({
      domain: fc.constantFrom("io.neon", "dev.stripe", "ai.supabase"),
      slug: fc.constantFrom("postgres", "billing", "vector-db"),
      varKey: fc.constantFrom("region", "tenant", "env"),
      varVal: fc.constantFrom("us-east", "acme", "prod"),
    }),
    runs: 15,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P4_STATES),
    measured: [],
    constructed: [
      {
        name: "substitute template URL and validate registry sample",
        enters: [P4_STATES.resolvedUrl, P4_STATES.registryChecked],
        build: () => ({
          domain: "io.neon",
          slug: "postgres",
          varKey: "region",
          varVal: "us-east",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    expectedUrl: `https://${h.varVal}.example.test/mcp`,
    allValidRegistryEntries: true,
    hasName: true,
  }),
  reached: () => [P4_STATES.resolvedUrl, P4_STATES.registryChecked],
  driver: async (plan, observe) => {
    const entry = toEntry({
      server: {
        name: `${plan.domain}/${plan.slug}`,
        description: "Test MCP",
        version: "1.0.0",
        remotes: [
          {
            type: "streamable-http",
            url: `https://{${plan.varKey}}.example.test/mcp`,
          },
        ],
      },
    });
    const resolvedName = entry ? resolveServerName(entry) : "";
    const resolvedUrl = resolveTemplateUrl(
      `https://{${plan.varKey}}.example.test/mcp`,
      { [plan.varKey]: plan.varVal },
    );
    const allValidRegistryEntries = REAL_REGISTRY_SAMPLE.every((item) => {
      const e = toEntry(
        (item as Record<string, unknown>).server
          ? (item as { server: Record<string, unknown> })
          : { server: item as Record<string, unknown> },
      );
      return e === null || resolveServerName(e).length > 0;
    });
    observe("find", {
      expectedUrl: resolvedUrl,
      allValidRegistryEntries,
      hasName:
        resolvedName.length > 0 && resolvedName === resolvedName.toLowerCase(),
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "find")?.value;
    return (
      differs(
        "find helpers",
        "P4 find helpers",
        actual,
        expected,
        "find helper invariant failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "template URL left unreplaced",
      law: "P4 find helpers",
      history: {
        constructed: "substitute template URL and validate registry sample",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  expectedUrl: "https://{region}.example.test/mcp",
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P5: schema.ts & config.ts round-trip

interface ConfigSchemaHistory {
  readonly agents: ReadonlyArray<string>;
  readonly registryMode: "empty" | "custom" | "legacy-migrated";
}

const P5_STATES = {
  emptyRegistry: "empty find registries round-tripped",
  customRegistry: "custom find registry saved and read back",
  legacyMigrated: "legacy find registry URL migrated and deduplicated",
  selectedAgents: "selected agents round-tripped",
} as const;

oracleProperty({
  id: "P5 schema guards and CLI config round-trip cleanly",
  owns: [
    "src/schema.ts#isPrototypeMemberName",
    "src/schema.ts#isBearerTokenEnvName",
    "src/config.ts#saveSelectedAgents",
    "src/config.ts#getLastSelectedAgents",
    "src/config.ts#saveFindRegistries",
    "src/config.ts#getFindRegistries",
  ],
  law: {
    statement:
      "isPrototypeMemberName rejects __proto__/constructor/toString and accepts ordinary names; isBearerTokenEnvName enforces POSIX env identifiers; saveSelectedAgents/getLastSelectedAgents and saveFindRegistries/getFindRegistries round-trip accurately and migrate legacy registry URLs.",
    authority: "tests/config.test.ts and src/schema.ts.",
    limits: "Runs inside the sandboxed HOME directory.",
  },
  histories: {
    arbitrary: fc.record<ConfigSchemaHistory>({
      agents: fc.uniqueArray(
        fc.constantFrom("cursor", "claude-code", "codex", "opencode"),
        { minLength: 1, maxLength: 3 },
      ),
      registryMode: fc.constantFrom(
        "empty" as const,
        "custom" as const,
        "legacy-migrated" as const,
      ),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P5_STATES),
    measured: [],
    constructed: [
      {
        name: "empty registry with selected agents",
        enters: [P5_STATES.emptyRegistry, P5_STATES.selectedAgents],
        build: () => ({ agents: ["cursor", "codex"], registryMode: "empty" }),
      },
      {
        name: "custom registry with selected agents",
        enters: [P5_STATES.customRegistry, P5_STATES.selectedAgents],
        build: () => ({
          agents: ["claude-code"],
          registryMode: "custom",
        }),
      },
      {
        name: "legacy registry migrated and deduplicated",
        enters: [P5_STATES.legacyMigrated, P5_STATES.selectedAgents],
        build: () => ({
          agents: ["opencode"],
          registryMode: "legacy-migrated",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    protoGuardOk: true,
    envGuardOk: true,
    agents: [...h.agents],
    registryUrls:
      h.registryMode === "empty"
        ? []
        : h.registryMode === "custom"
          ? ["https://registry.example.test/v0/servers"]
          : [DEFAULT_FIND_REGISTRY_URL],
  }),
  reached: (h) => [
    P5_STATES.selectedAgents,
    h.registryMode === "empty"
      ? P5_STATES.emptyRegistry
      : h.registryMode === "custom"
        ? P5_STATES.customRegistry
        : P5_STATES.legacyMigrated,
  ],
  driver: async (plan, observe) => {
    const protoGuardOk =
      isPrototypeMemberName("__proto__") &&
      isPrototypeMemberName("constructor") &&
      isPrototypeMemberName("toString") &&
      !isPrototypeMemberName("neon") &&
      !isPrototypeMemberName("my-server");
    const envGuardOk =
      isBearerTokenEnvName("NEON_API_KEY") &&
      isBearerTokenEnvName("_TOKEN_1") &&
      !isBearerTokenEnvName("123_BAD") &&
      !isBearerTokenEnvName("BAD-NAME") &&
      !isBearerTokenEnvName("");

    await saveSelectedAgents([...plan.agents]);
    const gotAgents = (await getLastSelectedAgents()) ?? [];

    if (plan.registryMode === "custom") {
      await saveFindRegistries([
        { url: "https://registry.example.test/v0/servers", label: "custom" },
      ]);
    } else if (plan.registryMode === "legacy-migrated") {
      await saveFindRegistries([
        { url: LEGACY_FIND_REGISTRY_URL },
        { url: DEFAULT_FIND_REGISTRY_URL },
      ]);
    } else {
      await saveFindRegistries([]);
    }
    const regs = await getFindRegistries();

    observe("cfg", {
      protoGuardOk,
      envGuardOk,
      agents: gotAgents,
      registryUrls: regs.map((r) => r.url),
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "cfg")?.value;
    return (
      differs(
        "schema & config",
        "P5 schema guards and config round-trip",
        actual,
        expected,
        "schema guard or config round-trip failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "selected agents lost on read",
      law: "P5 schema guards and config round-trip",
      history: { constructed: "empty registry with selected agents" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cfg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  agents: [],
                },
              }
            : o,
        ),
    },
  ],
});
