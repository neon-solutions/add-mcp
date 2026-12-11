/*
This oracle owns OpenCode's dual-layout config logic in `src/opencode-config.ts`
(V1 `mcp.<name>` and V2 `mcp.servers.<name>`), exercised through the public API
(`upsertServer`, `removeServer`, `listInstalledServers`) and OpenCode helpers.

Laws:
- O1, layout and comment preservation across V1 and V2. For every valid
  `opencode.json` or `opencode.jsonc` in V1 (`mcp.<name>`) or V2
  (`mcp.servers.<name>`), including a V1 server literally named `"servers"`,
  `upsertServer` and `removeServer` preserve the existing layout, unrelated
  top-level keys, and JSONC comments outside the edited server entry.
- O2, list matches installed servers in V1 and V2. After every upsert or remove,
  `listInstalledServers({ agents: ["opencode"], cwd })` reports exact installed
  server names and entries with no error.
- O3, malformed JSONC is refused without changing bytes. On invalid JSONC in
  `opencode.jsonc`, `upsertServer` and `removeServer` return `{ success: false }`
  leaving the file byte-identical, and `listInstalledServers` reports `error`.
- O4, UTF-8 BOM-prefixed OpenCode configs round-trip cleanly and `removeServer`
  leaves non-server settings inside `mcp.servers` untouched (even when a legacy
  `mcp.<name>` entry shares the name).

Limits. Project configs only.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import * as jsonc from "jsonc-parser";
import {
  existsSync,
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
  violation,
  type ConstructedHistory,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  listInstalledServers,
  removeServer,
  upsertServer,
} from "../src/lib.js";
import { readOpenCodeLayout } from "../src/opencode-config.js";

type Layout = "v1" | "v2";

interface Step {
  readonly kind: "upsert" | "remove";
  readonly name: string;
  readonly remote: boolean;
  readonly target: string;
}

interface History {
  readonly layout: Layout;
  readonly filename: "opencode.json" | "opencode.jsonc";
  readonly startMode: "absent" | "comments-only" | "data";
  readonly v1ServerNamedServers: boolean;
  readonly includeComment: boolean;
  readonly steps: ReadonlyArray<Step>;
}

interface Plan {
  readonly layout: Layout;
  readonly filename: "opencode.json" | "opencode.jsonc";
  readonly startText: string | null;
  readonly startNames: ReadonlyArray<string>;
  readonly expectedLayout: Layout;
  readonly commentMarker: string | null;
  readonly steps: ReadonlyArray<Step>;
}

const NAMES = ["neon", "github", "keep", "postgres"] as const;
const MARKER = "oracle-opencode-comment-1";

const grammar = fc.record<History>({
  layout: fc.constantFrom("v1" as const, "v2" as const),
  filename: fc.constantFrom(
    "opencode.json" as const,
    "opencode.jsonc" as const,
  ),
  startMode: fc.oneof(
    { weight: 5, arbitrary: fc.constant("data" as const) },
    { weight: 1, arbitrary: fc.constant("comments-only" as const) },
    { weight: 1, arbitrary: fc.constant("absent" as const) },
  ),
  v1ServerNamedServers: fc.boolean(),
  includeComment: fc.boolean(),
  steps: fc.array(
    fc.record({
      kind: fc.constantFrom("upsert" as const, "remove" as const),
      name: fc.constantFrom(...NAMES),
      remote: fc.boolean(),
      target: fc.constantFrom(
        "https://mcp.neon.tech/mcp",
        "https://example.com/mcp",
        "npx",
      ),
    }),
    { minLength: 1, maxLength: 4 },
  ),
});

function resolve(h: History): Plan {
  if (h.startMode === "absent") {
    return {
      layout: "v1",
      filename: "opencode.json",
      startText: null,
      startNames: [],
      expectedLayout: "v1",
      commentMarker: null,
      steps: h.steps,
    };
  }
  if (h.startMode === "comments-only") {
    return {
      layout: "v1",
      filename: "opencode.jsonc",
      startText: `// ${MARKER}\n`,
      startNames: [],
      expectedLayout: "v1",
      commentMarker: MARKER,
      steps: h.steps,
    };
  }

  const commentLine =
    h.filename === "opencode.jsonc" && h.includeComment
      ? `  // ${MARKER}\n`
      : "";
  const commentMarker =
    h.filename === "opencode.jsonc" && h.includeComment ? MARKER : null;

  if (h.layout === "v2") {
    const startText =
      `{\n${commentLine}  "theme": "dark",\n  "mcp": {\n    "servers": {\n` +
      `      "keep": { "type": "remote", "url": "https://keep.example/mcp" }\n` +
      `    }\n  }\n}\n`;
    return {
      layout: "v2",
      filename: h.filename,
      startText,
      startNames: ["keep"],
      expectedLayout: "v2",
      commentMarker,
      steps: h.steps,
    };
  }

  const entries: Array<string> = [
    `    "keep": { "type": "remote", "url": "https://keep.example/mcp" }`,
  ];
  const startNames = ["keep"];
  if (h.v1ServerNamedServers) {
    entries.push(
      `    "servers": { "type": "remote", "url": "https://servers.example/mcp" }`,
    );
    startNames.push("servers");
  }
  const startText =
    `{\n${commentLine}  "theme": "dark",\n  "mcp": {\n` +
    `${entries.join(",\n")}\n  }\n}\n`;

  return {
    layout: "v1",
    filename: h.filename,
    startText,
    startNames: startNames.sort(),
    expectedLayout: "v1",
    commentMarker,
    steps: h.steps,
  };
}

type OpenCodeEntry = Record<string, unknown>;

function stepToOpenCodeEntry(step: Step, layout: Layout): OpenCodeEntry {
  const base: OpenCodeEntry = step.remote
    ? {
        type: "remote",
        url: step.target.startsWith("http")
          ? step.target
          : "https://mcp.neon.tech/mcp",
      }
    : {
        type: "local",
        command: ["npx", "-y", "@neon/mcp"],
        environment: {},
      };
  return layout === "v1" ? { ...base, enabled: true } : base;
}

function model(plan: Plan) {
  const entries = new Map<string, OpenCodeEntry>();
  if (plan.startNames.includes("keep")) {
    entries.set("keep", { type: "remote", url: "https://keep.example/mcp" });
  }
  if (plan.startNames.includes("servers")) {
    entries.set("servers", {
      type: "remote",
      url: "https://servers.example/mcp",
    });
  }
  let fileExists = plan.startText !== null;
  return {
    steps: plan.steps.map((step) => {
      if (step.kind === "upsert") {
        entries.set(step.name, stepToOpenCodeEntry(step, plan.expectedLayout));
        fileExists = true;
      } else {
        entries.delete(step.name);
      }
      const sortedEntries = [...entries.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      return {
        fileExists,
        names: sortedEntries.map(([name]) => name),
        entries: sortedEntries,
        layout: plan.expectedLayout,
        commentMarker: plan.commentMarker,
      };
    }),
  };
}

const STATES = {
  v1: "V1 mcp.<name> layout",
  v2: "V2 mcp.servers.<name> layout",
  v1ServersCollision: "V1 server literally named servers",
  jsoncComment: "JSONC comment preserved",
  commentsOnly: "comment-only opencode.jsonc",
  fileAbsent: "no opencode config file",
  upsertNew: "upsert new server",
  removePresent: "remove present server",
  removeAbsent: "remove absent server",
} as const;
const ALL_STATES: ReadonlyArray<string> = Object.values(STATES);

function reached(plan: Plan): Array<string> {
  const s = new Set<string>();
  s.add(plan.layout === "v1" ? STATES.v1 : STATES.v2);
  if (plan.startText === null) s.add(STATES.fileAbsent);
  else if (plan.startText.trim().startsWith("//")) s.add(STATES.commentsOnly);
  if (plan.startNames.includes("servers")) s.add(STATES.v1ServersCollision);
  if (plan.commentMarker) s.add(STATES.jsoncComment);

  const names = new Set(plan.startNames);
  for (const step of plan.steps) {
    if (step.kind === "upsert") {
      if (!names.has(step.name)) s.add(STATES.upsertNew);
      names.add(step.name);
    } else {
      s.add(names.has(step.name) ? STATES.removePresent : STATES.removeAbsent);
      names.delete(step.name);
    }
  }
  return [...s];
}

interface StepObs {
  readonly step: number;
  readonly success: boolean;
  readonly removed?: boolean;
  readonly fileExists: boolean;
  readonly layout: Layout | null;
  readonly v2ServerNames: ReadonlyArray<string>;
  readonly v2StrayTopLevelNames: ReadonlyArray<string>;
  readonly v1ServerNames: ReadonlyArray<string>;
  readonly theme: unknown;
  readonly hasMarker: boolean;
  readonly listedNames: ReadonlyArray<string>;
  readonly listedEntries: ReadonlyArray<readonly [string, OpenCodeEntry]>;
  readonly listError?: string;
}

function normalizeListedEntry(
  rawConfig: Record<string, unknown>,
): OpenCodeEntry {
  return JSON.parse(JSON.stringify(rawConfig)) as OpenCodeEntry;
}

async function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const cwd = mkdtempSync(join(tmpdir(), "add-mcp-opencode-oracle-"));
  try {
    const startPath = join(cwd, plan.filename);
    if (plan.startText !== null) {
      writeFileSync(startPath, plan.startText);
    }
    for (const [i, step] of plan.steps.entries()) {
      const res =
        step.kind === "upsert"
          ? upsertServer(
              "opencode",
              step.name,
              step.remote
                ? {
                    type: "http",
                    url: step.target.startsWith("http")
                      ? step.target
                      : "https://mcp.neon.tech/mcp",
                  }
                : { command: "npx", args: ["-y", "@neon/mcp"] },
              { local: true, cwd },
            )
          : removeServer("opencode", step.name, { local: true, cwd });

      const activePath = res.path || startPath;
      const fileExists = existsSync(activePath);
      let layout: Layout | null = null;
      let v2ServerNames: ReadonlyArray<string> = [];
      let v2StrayTopLevelNames: ReadonlyArray<string> = [];
      let v1ServerNames: ReadonlyArray<string> = [];
      let theme: unknown;
      let hasMarker = false;
      if (fileExists) {
        const raw = readFileSync(activePath, "utf-8");
        hasMarker = plan.commentMarker
          ? raw.includes(plan.commentMarker)
          : true;
        const parsed = jsonc.parse(raw) as Record<string, unknown> | undefined;
        theme = parsed?.theme;
        const rawLayout = readOpenCodeLayout(activePath);
        layout = rawLayout.nativeMap !== null ? "v2" : "v1";
        const mcpObj =
          parsed?.mcp &&
          typeof parsed.mcp === "object" &&
          !Array.isArray(parsed.mcp)
            ? (parsed.mcp as Record<string, unknown>)
            : {};
        const serversObj =
          mcpObj.servers &&
          typeof mcpObj.servers === "object" &&
          !Array.isArray(mcpObj.servers)
            ? (mcpObj.servers as Record<string, unknown>)
            : null;
        if (layout === "v2") {
          v2ServerNames = serversObj ? Object.keys(serversObj).sort() : [];
          v2StrayTopLevelNames = Object.keys(mcpObj)
            .filter((k) => k !== "servers")
            .sort();
        } else {
          v1ServerNames = Object.keys(mcpObj).sort();
        }
      }

      const listed = await listInstalledServers({ agents: ["opencode"], cwd });
      const entry = listed[0];
      const listedEntries = (entry?.servers ?? [])
        .map(
          (x) =>
            [
              x.serverName,
              normalizeListedEntry(x.config as Record<string, unknown>),
            ] as const,
        )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      observe("step", {
        step: i,
        success: res.success,
        ...("removed" in res ? { removed: res.removed } : {}),
        fileExists,
        layout,
        v2ServerNames,
        v2StrayTopLevelNames,
        v1ServerNames,
        theme,
        hasMarker,
        listedNames: listedEntries.map(([name]) => name),
        listedEntries,
        ...(entry?.error ? { listError: entry.error } : {}),
      } satisfies StepObs);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "V2 layout with JSONC comment, upsert and remove",
    enters: [
      STATES.v2,
      STATES.jsoncComment,
      STATES.upsertNew,
      STATES.removePresent,
    ],
    build: (base) => ({
      ...base,
      layout: "v2",
      filename: "opencode.jsonc",
      startMode: "data",
      includeComment: true,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          remote: true,
          target: "https://mcp.neon.tech/mcp",
        },
        { kind: "remove", name: "keep", remote: true, target: "npx" },
      ],
    }),
  },
  {
    name: "V1 layout with server literally named servers",
    enters: [STATES.v1, STATES.v1ServersCollision, STATES.upsertNew],
    build: (base) => ({
      ...base,
      layout: "v1",
      filename: "opencode.json",
      startMode: "data",
      v1ServerNamedServers: true,
      includeComment: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          remote: true,
          target: "https://mcp.neon.tech/mcp",
        },
      ],
    }),
  },
  {
    name: "comment-only opencode.jsonc",
    enters: [STATES.commentsOnly, STATES.jsoncComment, STATES.upsertNew],
    build: (base) => ({
      ...base,
      layout: "v1",
      filename: "opencode.jsonc",
      startMode: "comments-only",
      includeComment: true,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          remote: true,
          target: "https://mcp.neon.tech/mcp",
        },
      ],
    }),
  },
  {
    name: "absent file with remove then upsert",
    enters: [STATES.fileAbsent, STATES.removeAbsent, STATES.upsertNew],
    build: (base) => ({
      ...base,
      startMode: "absent",
      steps: [
        { kind: "remove", name: "github", remote: true, target: "npx" },
        { kind: "upsert", name: "neon", remote: false, target: "npx" },
      ],
    }),
  },
];

const RUNS = { runs: 18, fixedSeeds: [20261210], bases: 1 } as const;
const TIMEOUT = 30_000;
const LIMITS = "Project installs only.";

oracleProperty({
  id: "O1 OpenCode preserves V1/V2 layout, unrelated keys, and JSONC comments",
  owns: [
    "src/opencode-config.ts#readOpenCodeLayout",
    "src/opencode-config.ts#resolveOpenCodeUpsertKey",
    "src/opencode-config.ts#removeOpenCodeServer",
  ],
  law: {
    statement:
      "For every valid V1 (mcp.<name>) or V2 (mcp.servers.<name>) OpenCode config, including a V1 server named 'servers', upsertServer and removeServer succeed, preserve the layout, keep unrelated top-level keys, and keep JSONC comments.",
    authority:
      "tests/opencode-config.test.ts and src/opencode-config.ts V1/V2 schema support.",
    limits: LIMITS,
  },
  histories: {
    arbitrary: grammar,
    ...RUNS,
    states: ALL_STATES,
    measured: [],
    constructed: CONSTRUCTED,
  },
  resolve,
  model,
  reached,
  driver,
  timeout: TIMEOUT,
  check: (plan, trace, expected): Verdict => {
    const obs = trace
      .filter((o) => o.checkpoint === "step")
      .map((o) => o.value as StepObs);
    const hasTheme =
      plan.startText !== null && plan.startText.includes('"theme"');
    for (const [i, exp] of expected.steps.entries()) {
      const rec = obs[i];
      if (!rec) {
        return violation(
          `step ${i} missing`,
          "expected step observation was not recorded",
          "O1 OpenCode layout preservation",
          { actual: obs.length, expected: expected.steps.length },
        );
      }
      const okDiff = differs(
        `step ${i} success`,
        "O1 OpenCode layout preservation",
        rec.success,
        true,
        "OpenCode operation did not succeed",
      );
      if (okDiff) return okDiff;

      const existsDiff = differs(
        `step ${i} fileExists`,
        "O1 OpenCode layout preservation",
        rec.fileExists,
        exp.fileExists,
        "OpenCode config file existence disagreed with model",
      );
      if (existsDiff) return existsDiff;
      if (!exp.fileExists) continue;

      if (exp.layout === "v2") {
        const layDiff = differs(
          `step ${i} layout`,
          "O1 OpenCode layout preservation",
          {
            layout: rec.layout,
            v2ServerNames: rec.v2ServerNames,
            v2StrayTopLevelNames: rec.v2StrayTopLevelNames,
          },
          {
            layout: "v2",
            v2ServerNames: exp.names,
            v2StrayTopLevelNames: [],
          },
          "V2 layout was downgraded or placed a server outside mcp.servers",
        );
        if (layDiff) return layDiff;
      } else {
        const layDiff = differs(
          `step ${i} layout`,
          "O1 OpenCode layout preservation",
          { layout: rec.layout, v1ServerNames: rec.v1ServerNames },
          { layout: "v1", v1ServerNames: exp.names },
          "V1 layout was misclassified or placed a server outside mcp",
        );
        if (layDiff) return layDiff;
      }

      if (hasTheme) {
        const themeDiff = differs(
          `step ${i} theme`,
          "O1 OpenCode layout preservation",
          rec.theme,
          "dark",
          "unrelated top-level key 'theme' was lost",
        );
        if (themeDiff) return themeDiff;
      }

      if (exp.commentMarker) {
        const markDiff = differs(
          `step ${i} comment`,
          "O1 OpenCode layout preservation",
          rec.hasMarker,
          true,
          "JSONC comment was lost",
        );
        if (markDiff) return markDiff;
      }
    }
    return pass;
  },
  calibrations: [
    {
      name: "V2 layout downgraded to V1",
      law: "O1 OpenCode layout preservation",
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: (trace) =>
        trace.map((o, idx) =>
          idx === 0
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as StepObs), layout: "v1" },
              }
            : o,
        ),
    },
    {
      name: "V2 server misplaced outside mcp.servers",
      law: "O1 OpenCode layout preservation",
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: (trace) =>
        trace.map((o, idx) =>
          idx === 0
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as StepObs),
                  v2ServerNames: ["keep"],
                  v2StrayTopLevelNames: ["neon"],
                },
              }
            : o,
        ),
    },
  ],
});

oracleProperty({
  id: "O2 OpenCode list matches installed servers across V1 and V2",
  owns: ["src/opencode-config.ts#listOpenCodeServers"],
  law: {
    statement:
      "After every upsertServer or removeServer on a valid V1 or V2 OpenCode config, listInstalledServers({ agents: ['opencode'], cwd }) reports no error and lists the exact installed server names and entries.",
    authority:
      "src/opencode-config.ts#listOpenCodeServers and tests/opencode-config.test.ts.",
    limits: LIMITS,
  },
  histories: {
    arbitrary: grammar,
    ...RUNS,
    states: ALL_STATES,
    measured: [],
    constructed: CONSTRUCTED,
  },
  resolve,
  model,
  reached,
  driver,
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const obs = trace
      .filter((o) => o.checkpoint === "step")
      .map((o) => o.value as StepObs);
    for (const [i, exp] of expected.steps.entries()) {
      const rec = obs[i];
      if (!rec) {
        return violation(
          `step ${i} missing`,
          "expected step observation was not recorded",
          "O2 OpenCode list matches installed servers",
          { actual: obs.length, expected: expected.steps.length },
        );
      }
      const diff = differs(
        `step ${i} list`,
        "O2 OpenCode list matches installed servers",
        { entries: rec.listedEntries, errored: Boolean(rec.listError) },
        { entries: exp.entries, errored: false },
        "listed OpenCode servers do not match model",
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "listed names drop 'servers' in V1",
      law: "O2 OpenCode list matches installed servers",
      history: { constructed: "V1 layout with server literally named servers" },
      corrupt: (trace) =>
        trace.map((o, idx) =>
          idx === 0
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as StepObs),
                  listedEntries: (o.value as StepObs).listedEntries.filter(
                    ([name]) => name !== "servers",
                  ),
                },
              }
            : o,
        ),
    },
    {
      name: "listed server URL mutated while name unchanged",
      law: "O2 OpenCode list matches installed servers",
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: (trace) =>
        trace.map((o, idx) =>
          idx === 0
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as StepObs),
                  listedEntries: (o.value as StepObs).listedEntries.map(
                    ([name, entry]) =>
                      name === "keep"
                        ? ([
                            name,
                            {
                              type: "remote",
                              url: "https://wrong.example/mcp",
                            },
                          ] as const)
                        : ([name, entry] as const),
                  ),
                },
              }
            : o,
        ),
    },
    {
      name: "V2 entry unexpectedly contains legacy enabled field",
      law: "O2 OpenCode list matches installed servers",
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: (trace) =>
        trace.map((o, idx) =>
          idx === 0
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as StepObs),
                  listedEntries: (o.value as StepObs).listedEntries.map(
                    ([name, entry]) =>
                      name === "neon"
                        ? ([name, { ...entry, enabled: true }] as const)
                        : ([name, entry] as const),
                  ),
                },
              }
            : o,
        ),
    },
  ],
});

// O3: Malformed JSONC refusal
interface BadHistory {
  readonly op: "upsert" | "remove";
  readonly body: string;
}

const BAD_STATES = {
  upsertBad: "refused upsert on invalid JSONC",
  removeBad: "refused remove on invalid JSONC",
} as const;

oracleProperty({
  id: "O3 OpenCode refuses malformed JSONC without changing bytes",
  owns: [
    "src/opencode-config.ts#listOpenCodeServers",
    "src/opencode-config.ts#removeOpenCodeServer",
  ],
  law: {
    statement:
      "When opencode.jsonc contains invalid JSONC, upsertServer and removeServer return success: false leaving file bytes untouched, and listInstalledServers reports error with no servers.",
    authority:
      "src/opencode-config.ts#parseOpenCodeJsonc and web/content/docs/03-sdk/01-reference.mdx.",
    limits: "Malformed JSONC project files only.",
  },
  histories: {
    arbitrary: fc.record<BadHistory>({
      op: fc.constantFrom("upsert" as const, "remove" as const),
      body: fc.constantFrom(
        '{ "mcp": { "broken": } }',
        "not json at all",
        '{"mcp": [1, 2',
      ),
    }),
    runs: 10,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(BAD_STATES),
    measured: [],
    constructed: [
      {
        name: "upsert on malformed opencode.jsonc",
        enters: [BAD_STATES.upsertBad],
        build: () => ({ op: "upsert", body: '{ "mcp": { "broken": } }' }),
      },
      {
        name: "remove on malformed opencode.jsonc",
        enters: [BAD_STATES.removeBad],
        build: () => ({ op: "remove", body: '{ "mcp": { "broken": } }' }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({ bytes: h.body }),
  reached: (h) => [
    h.op === "upsert" ? BAD_STATES.upsertBad : BAD_STATES.removeBad,
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-oc-bad-"));
    try {
      const path = join(cwd, "opencode.jsonc");
      writeFileSync(path, plan.body);
      const res =
        plan.op === "upsert"
          ? upsertServer(
              "opencode",
              "neon",
              { type: "http", url: "https://mcp.neon.tech/mcp" },
              { local: true, cwd },
            )
          : removeServer("opencode", "neon", { local: true, cwd });
      const listed = await listInstalledServers({ agents: ["opencode"], cwd });
      observe("res", {
        success: res.success,
        bytes: readFileSync(path, "utf-8"),
        listHasError: Boolean(listed[0]?.error),
        listCount: listed[0]?.servers.length ?? -1,
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "res")?.value;
    return (
      differs(
        "malformed refusal",
        "O3 OpenCode refuses malformed JSONC",
        actual,
        {
          success: false,
          bytes: expected.bytes,
          listHasError: true,
          listCount: 0,
        },
        "malformed opencode.jsonc was not refused cleanly",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "list hides malformed error",
      law: "O3 OpenCode refuses malformed JSONC",
      history: { constructed: "upsert on malformed opencode.jsonc" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "res"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  listHasError: false,
                },
              }
            : o,
        ),
    },
  ],
});

// O4: UTF-8 BOM and non-server keys inside mcp.servers
type O4Mode =
  | "bom-roundtrip"
  | "non-server-setting"
  | "non-server-shadowing-legacy";

interface O4History {
  readonly mode: O4Mode;
  readonly keyName: string;
}

const O4_STATES = {
  bomRoundtrip: "UTF-8 BOM opencode.jsonc round-trips through upsert and list",
  nonServerProtected:
    "removeServer leaves non-server setting under mcp.servers untouched",
  shadowedLegacyProtected:
    "removeServer leaves non-server setting and shadowed legacy entry untouched",
} as const;

oracleProperty({
  id: "O4 OpenCode reads UTF-8 BOM configs and never removes non-server settings under mcp.servers",
  owns: [
    "src/opencode-config.ts#parseOpenCodeJsonc",
    "src/opencode-config.ts#removeOpenCodeServer",
    "src/opencode-config.ts#listOpenCodeServers",
  ],
  law: {
    statement:
      "OpenCode configs starting with a UTF-8 BOM upsert and list with no error, and removeServer leaves any non-server key under mcp.servers (such as a string setting) untouched with removed: false even if a legacy mcp.<name> server shares the key.",
    authority: "tests/lib.test.ts and src/opencode-config.ts (issue #158).",
    limits: LIMITS,
  },
  histories: {
    arbitrary: fc.record<O4History>({
      mode: fc.constantFrom(
        "bom-roundtrip",
        "non-server-setting",
        "non-server-shadowing-legacy",
      ),
      keyName: fc.constantFrom("note", "label", "meta"),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(O4_STATES),
    measured: [],
    constructed: [
      {
        name: "UTF-8 BOM opencode.jsonc upserts and lists cleanly",
        enters: [O4_STATES.bomRoundtrip],
        build: () => ({ mode: "bom-roundtrip", keyName: "note" }),
      },
      {
        name: "removeServer leaves non-server setting under mcp.servers untouched",
        enters: [O4_STATES.nonServerProtected],
        build: () => ({ mode: "non-server-setting", keyName: "note" }),
      },
      {
        name: "removeServer leaves non-server setting shadowing legacy entry untouched",
        enters: [O4_STATES.shadowedLegacyProtected],
        build: () => ({
          mode: "non-server-shadowing-legacy",
          keyName: "note",
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) =>
    h.mode === "bom-roundtrip"
      ? {
          ok: true,
          listHasError: false,
          listedNames: ["added", "keep"],
          removed: true,
          bytesUnchanged: false,
        }
      : {
          ok: true,
          listHasError: false,
          listedNames: ["keep"],
          removed: false,
          bytesUnchanged: true,
        },
  reached: (h) => [
    h.mode === "bom-roundtrip"
      ? O4_STATES.bomRoundtrip
      : h.mode === "non-server-setting"
        ? O4_STATES.nonServerProtected
        : O4_STATES.shadowedLegacyProtected,
  ],
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-oc-o4-"));
    try {
      const path = join(cwd, "opencode.jsonc");
      if (plan.mode === "bom-roundtrip") {
        writeFileSync(
          path,
          '\uFEFF{\n  "mcp": {\n    "keep": { "type": "remote", "url": "https://keep.example/mcp" }\n  }\n}\n',
        );
        const up = upsertServer(
          "opencode",
          "added",
          { type: "http", url: "https://added.example/mcp" },
          { local: true, cwd },
        );
        const listed = await listInstalledServers({
          agents: ["opencode"],
          cwd,
        });
        const rm = removeServer("opencode", "added", { local: true, cwd });
        observe("o4", {
          ok: up.success && rm.success,
          listHasError: Boolean(listed[0]?.error),
          listedNames: (listed[0]?.servers ?? [])
            .map((s) => s.serverName)
            .sort(),
          removed: rm.removed,
          bytesUnchanged: false,
        });
      } else {
        const legacyLine =
          plan.mode === "non-server-shadowing-legacy"
            ? `    "${plan.keyName}": { "type": "remote", "url": "https://legacy.example/mcp" },\n`
            : "";
        const content = `{\n  "mcp": {\n${legacyLine}    "servers": {\n      "${plan.keyName}": "hello",\n      "keep": { "type": "remote", "url": "https://keep.example/mcp" }\n    }\n  }\n}\n`;
        writeFileSync(path, content);
        const listed = await listInstalledServers({
          agents: ["opencode"],
          cwd,
        });
        const rm = removeServer("opencode", plan.keyName, {
          local: true,
          cwd,
        });
        observe("o4", {
          ok: rm.success,
          listHasError: Boolean(listed[0]?.error),
          listedNames: (listed[0]?.servers ?? [])
            .map((s) => s.serverName)
            .sort(),
          removed: rm.removed,
          bytesUnchanged: readFileSync(path, "utf-8") === content,
        });
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "o4")?.value;
    return (
      differs(
        "opencode bom and non-server guard",
        "O4 OpenCode BOM and non-server setting protection",
        actual,
        expected,
        "OpenCode BOM or non-server setting invariant failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "removeServer deletes non-server setting under mcp.servers",
      law: "O4 OpenCode BOM and non-server setting protection",
      history: {
        constructed:
          "removeServer leaves non-server setting under mcp.servers untouched",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "o4"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  removed: true,
                  bytesUnchanged: false,
                },
              }
            : o,
        ),
    },
  ],
});
