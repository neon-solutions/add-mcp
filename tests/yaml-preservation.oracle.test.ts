/*
This oracle owns YAML config preservation in `src/formats/yaml.ts`, used by
Hermes Agent (`~/.hermes/config.yaml`, YAML 1.1, `mcp_servers`) and Goose
(`~/.config/goose/config.yaml`, YAML 1.2, `extensions`).

```ts
writeYamlConfig(path, { mcp_servers: { neon: { url } } }, "mcp_servers", "1.1")
// → file parses to old data with only mcp_servers.neon set; unrelated comments stay
removeYamlConfigKey(path, "mcp_servers", "neon", "1.1")
// → file parses to old data without mcp_servers.neon; unrelated comments stay
```

Laws:
- Y1, upsert keeps unrelated YAML data and comments. For every valid block-style
  YAML config file (missing, empty, map absent, empty map `{}`, or existing
  servers) and every safe server name, `writeYamlConfig` writes valid YAML that
  parses to the previous document with only the target entry replaced, keeping
  all comments outside the server map and inside untouched sibling entries.
- Y2, remove keeps unrelated YAML data and comments. For every valid block-style
  YAML config file, `removeYamlConfigKey` removes only the target entry when
  present, leaves unrelated keys and comments intact, and leaves a missing file
  missing.
- Y3, invalid or flow-style YAML is refused without modifying bytes. On malformed
  YAML, a non-object top level, or a flow-style server map (`mcp_servers: { a: ... }`),
  both `writeYamlConfig` and `removeYamlConfigKey` throw an error and leave the
  file byte-identical.

Limits. Document-end markers (`...`), next-line empty mappings
(`mcp_servers:\n  {}`), unquoted YAML 1.1 boolean-like keys (`on`, `yes`, `no`,
`off`, `true`, `false`), and indented comments inside empty maps are excluded
from Y1/Y2 inputs.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { parse as parseYaml } from "yaml";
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
  type Calibration,
  type ConstructedHistory,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  readYamlConfig,
  removeYamlConfigKey,
  writeYamlConfig,
} from "../src/formats/yaml.js";

type YamlVersion = "1.1" | "1.2";

interface StoredServer {
  readonly name: string;
  readonly url: string;
  readonly comment: boolean;
}

interface Step {
  readonly kind: "upsert" | "remove";
  readonly name: string;
  readonly url: string;
}

interface History {
  readonly version: YamlVersion;
  readonly configKey: "mcp_servers" | "extensions";
  readonly filePresent: boolean;
  readonly mapMode: "absent" | "empty-inline" | "entries";
  readonly rest: ReadonlyArray<readonly [string, string | number | boolean]>;
  readonly servers: ReadonlyArray<StoredServer>;
  readonly topComment: boolean;
  readonly tailComment: boolean;
  readonly steps: ReadonlyArray<Step>;
}

interface Plan {
  readonly version: YamlVersion;
  readonly configKey: "mcp_servers" | "extensions";
  readonly startText: string | null;
  readonly startServers: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
    readonly marker: number | null;
  }>;
  readonly rest: ReadonlyArray<readonly [string, string | number | boolean]>;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly steps: ReadonlyArray<Step>;
}

interface ExpectedStep {
  readonly servers: ReadonlyArray<readonly [string, string]>;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly siblingMarkers: ReadonlyArray<number>;
}

interface Expected {
  readonly steps: ReadonlyArray<ExpectedStep>;
}

const SAFE_NAMES = [
  "neon",
  "github",
  "keep",
  "postgres-mcp",
  "my_server",
  "srv-2",
] as const;

const SAFE_KEYS = [
  "model",
  "provider",
  "theme",
  "max_tokens",
  "debug",
] as const;

const marker = (n: number) => `oracle-yaml-comment-${n}`;

const byKey = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;

function yamlScalar(v: string | number | boolean): string {
  if (typeof v === "string") return JSON.stringify(v);
  return String(v);
}

const YAML_URLS = [
  "https://mcp.neon.tech/mcp",
  "https://api.github.com/mcp",
  "https://example.com/mcp",
  "https://new.example/mcp",
  "https://updated.example/mcp",
] as const;

const grammar = fc.record<History>({
  version: fc.constantFrom("1.1" as const, "1.2" as const),
  configKey: fc.constantFrom("mcp_servers" as const, "extensions" as const),
  filePresent: fc.oneof(
    { weight: 4, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  ),
  mapMode: fc.constantFrom(
    "absent" as const,
    "empty-inline" as const,
    "entries" as const,
  ),
  rest: fc.uniqueArray(
    fc.tuple(
      fc.constantFrom(...SAFE_KEYS),
      fc.oneof(
        fc.constantFrom("gpt-4", "anthropic", "dark", "v1"),
        fc.integer({ min: 0, max: 1000 }),
        fc.boolean(),
      ),
    ),
    { selector: (e) => e[0], maxLength: 3 },
  ),
  servers: fc.uniqueArray(
    fc.record({
      name: fc.constantFrom(...SAFE_NAMES),
      url: fc.constantFrom(...YAML_URLS),
      comment: fc.boolean(),
    }),
    { selector: (s) => s.name, maxLength: 3 },
  ),
  topComment: fc.boolean(),
  tailComment: fc.boolean(),
  steps: fc.array(
    fc.record({
      kind: fc.constantFrom("upsert" as const, "remove" as const),
      name: fc.constantFrom(...SAFE_NAMES),
      url: fc.constantFrom(...YAML_URLS),
    }),
    { minLength: 1, maxLength: 4 },
  ),
});

function resolve(history: History): Plan {
  if (!history.filePresent) {
    return {
      version: history.version,
      configKey: history.configKey,
      startText: null,
      startServers: [],
      rest: [],
      outsideMarkers: [],
      steps: history.steps,
    };
  }

  let next = 0;
  const outsideMarkers: Array<number> = [];
  const lines: Array<string> = [];
  if (history.topComment) {
    outsideMarkers.push(next);
    lines.push(`# ${marker(next++)}`);
  }
  for (const [k, v] of history.rest) {
    lines.push(`${k}: ${yamlScalar(v)}`);
  }

  const startServers: Array<{
    readonly name: string;
    readonly url: string;
    readonly marker: number | null;
  }> = [];

  if (history.mapMode === "empty-inline") {
    lines.push(`${history.configKey}: {}`);
  } else if (history.mapMode === "entries" && history.servers.length > 0) {
    lines.push(`${history.configKey}:`);
    for (const s of history.servers) {
      let m: number | null = null;
      lines.push(`  ${s.name}:`);
      if (s.comment) {
        m = next++;
        lines.push(`    # ${marker(m)}`);
      }
      lines.push(`    url: ${s.url}`);
      startServers.push({ name: s.name, url: s.url, marker: m });
    }
  }

  if (history.tailComment) {
    outsideMarkers.push(next);
    lines.push(`# ${marker(next++)}`);
  }

  const startText = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  return {
    version: history.version,
    configKey: history.configKey,
    startText,
    startServers,
    rest: history.rest,
    outsideMarkers,
    steps: history.steps,
  };
}

function model(plan: Plan): Expected {
  const installed = new Map<string, { url: string; marker: number | null }>(
    plan.startServers.map((s) => [s.name, { url: s.url, marker: s.marker }]),
  );
  const steps = plan.steps.map((step) => {
    if (step.kind === "upsert") {
      installed.set(step.name, { url: step.url, marker: null });
    } else {
      installed.delete(step.name);
    }
    return {
      servers: [...installed.entries()]
        .map(([k, v]) => [k, v.url] as const)
        .sort(byKey),
      outsideMarkers: plan.outsideMarkers,
      siblingMarkers: [...installed.values()]
        .flatMap((v) => (v.marker === null ? [] : [v.marker]))
        .sort((a, b) => a - b),
    };
  });
  return { steps };
}

const STATES = {
  v11: "YAML 1.1 (Hermes)",
  v12: "YAML 1.2 (Goose)",
  fileAbsent: "missing file",
  mapAbsent: "file without server map",
  emptyInline: "empty inline map {}",
  upsertNew: "upsert new server",
  upsertExisting: "replace existing server",
  removePresent: "remove present server",
  removeAbsent: "remove absent server",
  mapEmptied: "remove last server",
  outsideComment: "comment outside server map",
  siblingComment: "comment inside sibling server",
} as const;
const ALL_STATES: ReadonlyArray<string> = Object.values(STATES);

function reached(plan: Plan): Array<string> {
  const s = new Set<string>();
  s.add(plan.version === "1.1" ? STATES.v11 : STATES.v12);
  if (plan.startText === null) s.add(STATES.fileAbsent);
  else if (plan.startText.includes(`${plan.configKey}: {}`))
    s.add(STATES.emptyInline);
  else if (plan.startServers.length === 0) s.add(STATES.mapAbsent);
  if (plan.outsideMarkers.length > 0) s.add(STATES.outsideComment);

  const names = new Set(plan.startServers.map((x) => x.name));
  const commented = new Set(
    plan.startServers.filter((x) => x.marker !== null).map((x) => x.name),
  );
  for (const step of plan.steps) {
    if ([...commented].some((n) => n !== step.name))
      s.add(STATES.siblingComment);
    if (step.kind === "upsert") {
      s.add(names.has(step.name) ? STATES.upsertExisting : STATES.upsertNew);
      names.add(step.name);
    } else {
      s.add(names.has(step.name) ? STATES.removePresent : STATES.removeAbsent);
      if (names.delete(step.name) && names.size === 0) s.add(STATES.mapEmptied);
    }
    commented.delete(step.name);
  }
  return [...s];
}

interface StepObs {
  readonly step: number;
  readonly threw?: string;
  readonly exists: boolean;
  readonly parsed?: Record<string, unknown>;
  readonly readBack?: Record<string, unknown>;
  readonly parseError?: string;
  readonly markers: ReadonlyArray<number>;
}

function extractMarkers(text: string): ReadonlyArray<number> {
  const out: Array<number> = [];
  for (const m of text.matchAll(/oracle-yaml-comment-(\d+)/g)) {
    out.push(Number(m[1]));
  }
  return out.sort((a, b) => a - b);
}

async function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const dir = mkdtempSync(join(tmpdir(), "add-mcp-yaml-oracle-"));
  try {
    const path = join(dir, "config.yaml");
    if (plan.startText !== null) {
      writeFileSync(path, plan.startText);
    }
    for (const [i, step] of plan.steps.entries()) {
      let threw: string | undefined;
      try {
        if (step.kind === "upsert") {
          writeYamlConfig(
            path,
            { [plan.configKey]: { [step.name]: { url: step.url } } },
            plan.configKey,
            plan.version,
          );
        } else {
          removeYamlConfigKey(path, plan.configKey, step.name, plan.version);
        }
      } catch (err) {
        threw = err instanceof Error ? err.message : String(err);
      }

      const exists = existsSync(path);
      let parsed: Record<string, unknown> | undefined;
      let readBack: Record<string, unknown> | undefined;
      let parseError: string | undefined;
      let markers: ReadonlyArray<number> = [];
      if (exists) {
        const raw = readFileSync(path, "utf-8");
        markers = extractMarkers(raw);
        try {
          const doc = parseYaml(raw, { version: plan.version });
          parsed =
            doc && typeof doc === "object" && !Array.isArray(doc)
              ? (doc as Record<string, unknown>)
              : {};
          readBack = readYamlConfig(path, plan.version);
        } catch (err) {
          parseError = err instanceof Error ? err.message : String(err);
        }
      }

      observe("step", {
        step: i,
        ...(threw ? { threw } : {}),
        exists,
        ...(parsed ? { parsed } : {}),
        ...(readBack ? { readBack } : {}),
        ...(parseError ? { parseError } : {}),
        markers,
      } satisfies StepObs);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function checkSteps(
  kindFilter: "upsert" | "remove",
  lawName: string,
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const obs = trace
    .filter((o) => o.checkpoint === "step")
    .map((o) => o.value as StepObs);
  let everExisted = plan.startText !== null;

  for (const [i, step] of plan.steps.entries()) {
    const rec = obs[i];
    const exp = expected.steps[i];
    if (!rec || !exp) {
      return violation(
        `step ${i} missing`,
        "expected step observation was not recorded",
        lawName,
        { actual: obs.length, expected: plan.steps.length },
      );
    }
    if (step.kind === "upsert") everExisted = true;

    if (step.kind !== kindFilter) continue;

    if (rec.threw) {
      return violation(`step ${i}`, `unexpected throw: ${rec.threw}`, lawName, {
        actual: rec.threw,
        expected: "no throw",
      });
    }

    if (!everExisted) {
      const missing = differs(
        `step ${i} file absent`,
        lawName,
        rec.exists,
        false,
        "remove on a missing YAML file created the file",
      );
      if (missing) return missing;
      continue;
    }

    if (rec.parseError) {
      return violation(
        `step ${i} parse`,
        `wrote invalid YAML: ${rec.parseError}`,
        lawName,
        { actual: rec.parseError, expected: "valid YAML" },
      );
    }

    const parsed = rec.parsed ?? {};
    const expectedServersObj = Object.fromEntries(
      exp.servers.map(([k, url]) => [k, { url }]),
    );
    const expectedBaseDoc = Object.fromEntries(plan.rest);
    const hasConfigKey = Object.prototype.hasOwnProperty.call(
      parsed,
      plan.configKey,
    );
    const expectedDoc =
      exp.servers.length === 0 && !hasConfigKey
        ? expectedBaseDoc
        : { ...expectedBaseDoc, [plan.configKey]: expectedServersObj };

    const docDiff = differs(
      `step ${i} document`,
      lawName,
      parsed,
      expectedDoc,
      "parsed YAML document does not match expected keys and servers",
    );
    if (docDiff) return docDiff;

    const readBack = rec.readBack ?? {};
    const readHasConfigKey = Object.prototype.hasOwnProperty.call(
      readBack,
      plan.configKey,
    );
    const expectedReadDoc =
      exp.servers.length === 0 && !readHasConfigKey
        ? expectedBaseDoc
        : { ...expectedBaseDoc, [plan.configKey]: expectedServersObj };
    const readDiff = differs(
      `step ${i} readYamlConfig`,
      lawName,
      readBack,
      expectedReadDoc,
      "readYamlConfig disagrees with expected YAML document",
    );
    if (readDiff) return readDiff;

    const missingOutside = exp.outsideMarkers.filter(
      (m) => !rec.markers.includes(m),
    );
    const outDiff = differs(
      `step ${i} outside comments`,
      lawName,
      missingOutside,
      [],
      "comment outside server map was lost",
    );
    if (outDiff) return outDiff;

    const missingSibling = exp.siblingMarkers.filter(
      (m) => !rec.markers.includes(m),
    );
    const sibDiff = differs(
      `step ${i} sibling comments`,
      lawName,
      missingSibling,
      [],
      "comment inside sibling server entry was lost",
    );
    if (sibDiff) return sibDiff;
  }

  return pass;
}

const CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "YAML 1.1 upsert into missing file",
    enters: [STATES.v11, STATES.fileAbsent, STATES.upsertNew],
    build: (base) => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        { kind: "upsert", name: "neon", url: "https://mcp.neon.tech/mcp" },
      ],
    }),
  },
  {
    name: "YAML 1.2 upsert into empty inline map with outside comments",
    enters: [
      STATES.v12,
      STATES.emptyInline,
      STATES.outsideComment,
      STATES.upsertNew,
    ],
    build: (base) => ({
      ...base,
      version: "1.2",
      configKey: "extensions",
      filePresent: true,
      mapMode: "empty-inline",
      topComment: true,
      tailComment: true,
      rest: [["provider", "anthropic"]],
      steps: [
        { kind: "upsert", name: "neon", url: "https://mcp.neon.tech/mcp" },
      ],
    }),
  },
  {
    name: "YAML 1.1 upsert into file without server map",
    enters: [STATES.v11, STATES.mapAbsent, STATES.upsertNew],
    build: (base) => ({
      ...base,
      version: "1.1",
      filePresent: true,
      mapMode: "absent",
      rest: [["model", "gpt-4"]],
      steps: [
        { kind: "upsert", name: "neon", url: "https://mcp.neon.tech/mcp" },
      ],
    }),
  },
  {
    name: "replace existing server beside commented sibling",
    enters: [STATES.upsertExisting, STATES.siblingComment],
    build: (base) => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        { name: "keep", url: "https://example.com/mcp", comment: true },
        { name: "neon", url: "https://mcp.neon.tech/mcp", comment: false },
      ],
      steps: [{ kind: "upsert", name: "neon", url: "https://new.example/mcp" }],
    }),
  },
  {
    name: "remove present server beside commented sibling",
    enters: [STATES.removePresent, STATES.siblingComment],
    build: (base) => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        { name: "keep", url: "https://example.com/mcp", comment: true },
        { name: "neon", url: "https://mcp.neon.tech/mcp", comment: false },
      ],
      steps: [
        { kind: "remove", name: "neon", url: "https://mcp.neon.tech/mcp" },
      ],
    }),
  },
  {
    name: "remove absent server and empty the map",
    enters: [STATES.removeAbsent, STATES.mapEmptied],
    build: (base) => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        { name: "neon", url: "https://mcp.neon.tech/mcp", comment: false },
      ],
      steps: [
        { kind: "remove", name: "github", url: "https://mcp.neon.tech/mcp" },
        { kind: "remove", name: "neon", url: "https://mcp.neon.tech/mcp" },
      ],
    }),
  },
];

const replaceStep = (
  trace: ReadonlyArray<Observation>,
  mutate: (obs: StepObs) => StepObs,
): ReadonlyArray<Observation> | undefined => {
  const idx = trace.findIndex((o) => o.checkpoint === "step");
  if (idx < 0) return undefined;
  return trace.map((o, i) =>
    i === idx
      ? { checkpoint: o.checkpoint, value: mutate(o.value as StepObs) }
      : o,
  );
};

const RUNS = { runs: 20, fixedSeeds: [20261210], bases: 1 } as const;
const TIMEOUT = 30_000;
const LIMITS =
  "Document-end markers (...), next-line empty mappings (mcp_servers:\\n  {}), unquoted YAML 1.1 boolean-like keys (on/yes/no/off/true/false), and indented comments inside empty server maps are excluded from Y1/Y2 inputs.";

oracleProperty({
  id: "Y1 YAML upsert keeps unrelated data and comments",
  owns: [
    "src/formats/yaml.ts#writeYamlConfig",
    "src/formats/yaml.ts#readYamlConfig",
  ],
  law: {
    statement:
      "For every valid block-style YAML 1.1 or 1.2 config file, writeYamlConfig updates only the target server entry, keeps all unrelated top-level keys, keeps comments outside the server map and inside untouched sibling servers, and agrees with readYamlConfig.",
    authority:
      "src/formats/yaml.ts header comment and tests/formats-remove.test.ts YAML preservation tests for Hermes Agent and Goose.",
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
  check: (plan, trace, expected) =>
    checkSteps(
      "upsert",
      "Y1 YAML upsert keeps unrelated data and comments",
      plan,
      trace,
      expected,
    ),
  calibrations: [
    {
      name: "outside comment dropped on upsert",
      law: "Y1 YAML upsert keeps unrelated data and comments",
      history: {
        constructed:
          "YAML 1.2 upsert into empty inline map with outside comments",
      },
      corrupt: (trace) => replaceStep(trace, (s) => ({ ...s, markers: [] })),
    },
    {
      name: "readYamlConfig mutates server URL while keeping name",
      law: "Y1 YAML upsert keeps unrelated data and comments",
      history: {
        constructed: "YAML 1.1 upsert into missing file",
      },
      corrupt: (trace) =>
        replaceStep(trace, (s) => ({
          ...s,
          readBack: {
            ...(s.readBack ?? {}),
            mcp_servers: { neon: { url: "https://corrupted.example/mcp" } },
          },
        })),
    },
    {
      name: "unexpected top-level key added to YAML document",
      law: "Y1 YAML upsert keeps unrelated data and comments",
      history: {
        constructed: "YAML 1.1 upsert into missing file",
      },
      corrupt: (trace) =>
        replaceStep(trace, (s) => ({
          ...s,
          parsed: { ...(s.parsed ?? {}), strayKey: true },
        })),
    },
  ],
});

oracleProperty({
  id: "Y2 YAML remove keeps unrelated data and comments",
  owns: [
    "src/formats/yaml.ts#removeYamlConfigKey",
    "src/formats/yaml.ts#readYamlConfig",
  ],
  law: {
    statement:
      "For every valid block-style YAML 1.1 or 1.2 config file, removeYamlConfigKey removes only the target entry when present, leaves unrelated keys and comments intact, and leaves a missing file missing.",
    authority:
      "src/formats/yaml.ts and tests/formats-remove.test.ts YAML removal tests.",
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
  check: (plan, trace, expected) =>
    checkSteps(
      "remove",
      "Y2 YAML remove keeps unrelated data and comments",
      plan,
      trace,
      expected,
    ),
  calibrations: [
    {
      name: "sibling comment dropped on remove",
      law: "Y2 YAML remove keeps unrelated data and comments",
      history: {
        constructed: "remove present server beside commented sibling",
      },
      corrupt: (trace) => replaceStep(trace, (s) => ({ ...s, markers: [] })),
    },
  ],
});

// Y3: Refusal on malformed, non-object, or flow-style YAML leaves bytes unchanged.
interface RefuseHistory {
  readonly kind: "malformed" | "non-object" | "flow-map";
  readonly op: "upsert" | "remove";
  readonly version: YamlVersion;
}

const REFUSE_STATES = {
  malformed: "malformed YAML syntax",
  nonObject: "non-object YAML root",
  flowMap: "flow-style server map",
  opUpsert: "refused upsert",
  opRemove: "refused remove",
} as const;

const refuseArbitrary = fc.record<RefuseHistory>({
  kind: fc.constantFrom(
    "malformed" as const,
    "non-object" as const,
    "flow-map" as const,
  ),
  op: fc.constantFrom("upsert" as const, "remove" as const),
  version: fc.constantFrom("1.1" as const, "1.2" as const),
});

function refuseBody(kind: RefuseHistory["kind"]): string {
  if (kind === "malformed") return "mcp_servers:\n  neon: [unterminated\n";
  if (kind === "non-object") return "- item1\n- item2\n";
  return "mcp_servers: { neon: { url: https://old.example } }\n";
}

oracleProperty({
  id: "Y3 YAML refuses invalid or flow-style configs without touching bytes",
  owns: [
    "src/formats/yaml.ts#writeYamlConfig",
    "src/formats/yaml.ts#removeYamlConfigKey",
  ],
  law: {
    statement:
      "On malformed YAML, a non-object root document, or a flow-style server map, writeYamlConfig and removeYamlConfigKey throw an error and leave the file bytes identical.",
    authority:
      "src/formats/yaml.ts refuses uneditable YAML rather than silently rewriting or corrupting user config files.",
    limits:
      "Covers malformed syntax, sequence root, and flow-style server map.",
  },
  histories: {
    arbitrary: refuseArbitrary,
    runs: 12,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(REFUSE_STATES),
    measured: [],
    constructed: [
      {
        name: "refuse malformed YAML on upsert",
        enters: [REFUSE_STATES.malformed, REFUSE_STATES.opUpsert],
        build: () => ({ kind: "malformed", op: "upsert", version: "1.1" }),
      },
      {
        name: "refuse non-object YAML on remove",
        enters: [REFUSE_STATES.nonObject, REFUSE_STATES.opRemove],
        build: () => ({ kind: "non-object", op: "remove", version: "1.2" }),
      },
      {
        name: "refuse flow-style map on upsert",
        enters: [REFUSE_STATES.flowMap, REFUSE_STATES.opUpsert],
        build: () => ({ kind: "flow-map", op: "upsert", version: "1.1" }),
      },
    ],
  },
  resolve: (h) => ({ ...h, body: refuseBody(h.kind) }),
  model: (plan) => ({ expectedBytes: plan.body }),
  reached: (plan) => [
    plan.kind === "malformed"
      ? REFUSE_STATES.malformed
      : plan.kind === "non-object"
        ? REFUSE_STATES.nonObject
        : REFUSE_STATES.flowMap,
    plan.op === "upsert" ? REFUSE_STATES.opUpsert : REFUSE_STATES.opRemove,
  ],
  driver: async (plan, observe) => {
    const dir = mkdtempSync(join(tmpdir(), "add-mcp-yaml-refuse-"));
    try {
      const path = join(dir, "config.yaml");
      writeFileSync(path, plan.body);
      let threw = false;
      try {
        if (plan.op === "upsert") {
          writeYamlConfig(
            path,
            { mcp_servers: { neon: { url: "https://mcp.neon.tech/mcp" } } },
            "mcp_servers",
            plan.version,
          );
        } else {
          removeYamlConfigKey(path, "mcp_servers", "neon", plan.version);
        }
      } catch {
        threw = true;
      }
      observe("result", { threw, afterBytes: readFileSync(path, "utf-8") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const rec = trace.find((o) => o.checkpoint === "result")?.value as
      | { threw: boolean; afterBytes: string }
      | undefined;
    const diff = differs(
      "refusal",
      "Y3 YAML refuses invalid or flow-style configs without touching bytes",
      rec,
      { threw: true, afterBytes: expected.expectedBytes },
      "expected throw and byte-identical file",
    );
    return diff ?? pass;
  },
  calibrations: [
    {
      name: "mutated bytes on refused edit",
      law: "Y3 YAML refuses invalid or flow-style configs without touching bytes",
      history: { constructed: "refuse malformed YAML on upsert" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                checkpoint: o.checkpoint,
                value: { threw: true, afterBytes: "changed" },
              }
            : o,
        ),
    },
  ],
});
