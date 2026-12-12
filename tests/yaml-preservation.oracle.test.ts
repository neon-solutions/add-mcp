/*
This oracle owns YAML config preservation in `src/formats/yaml.ts`, used by
Hermes Agent (`~/.hermes/config.yaml`, YAML 1.1, `mcp_servers`) and Goose
(`~/.config/goose/config.yaml`, YAML 1.2, `extensions`).

```ts
writeYamlConfig(path, { mcp_servers: { neon: { url } } }, "mcp_servers", "1.1")
// → file parses to old data with only mcp_servers.neon set; unrelated comments stay
writeYamlConfig(path, { mcp_servers: { neon: { url, env: { FLAG: "on" } } } }, "mcp_servers", "1.1")
// → Hermes reads FLAG as the string "on"; an unquoted `debug: on` elsewhere still reads true
removeYamlConfigKey(path, "mcp_servers", "neon", "1.1")
// → file parses to old data without mcp_servers.neon; unrelated comments stay
writeYamlConfig(path, config, "mcp_servers", "1.2") // → throws "Change it by hand" when mcp_servers is an alias or uses a << merge key
```

The same bytes mean different values to the two agents. Hermes reads with
PyYAML, so an unquoted `on` is `true`, `1:20` is 80, `017` is 15, and
`2026-10-23` is a date, while `0:20` and `0o17` stay strings; an unquoted `=`
or `<<` value, or a tab inside an unquoted scalar, makes `yaml.safe_load`
refuse the whole file. Goose reads YAML 1.2's core schema, where `on`, `1:20`,
`=`, and `2026-10-23` are strings, `017` is 17, and `0o17` is 15. A new string
must be written so that the agent reads it back as that string, and every
value already in the file must keep the value its agent reads.

Laws:
- Y1, upsert keeps unrelated YAML data and comments. For every valid block-style
  YAML config file (missing, empty, map absent, empty map `{}`, or existing
  servers) and every safe server name, `writeYamlConfig` writes YAML that the
  agent's YAML version reads as the previous document with only the target
  entry replaced and its new strings read back as written, keeps all comments
  outside the server map and inside untouched sibling entries, and
  `readYamlConfig` returns that same document.
- Y2, remove keeps unrelated YAML data and comments. For every valid block-style
  YAML config file, `removeYamlConfigKey` leaves a file that the agent's YAML
  version reads as the previous document without the target entry, keeps all
  comments outside the server map and inside the remaining entries,
  `readYamlConfig` returns that same document, and a missing file stays
  missing.
- Y3, invalid or uneditable YAML is refused without modifying bytes. On
  malformed YAML, a non-object top level, or a server map that add-mcp does not
  edit (a non-empty flow map, an alias, or a map that uses a `<<` merge key on
  itself or on the document root above it), both `writeYamlConfig` and
  `removeYamlConfigKey` throw and leave the file byte-identical; for an
  uneditable server map the error says to change it by hand.

The model types each unquoted scalar with the rules of the agent's YAML
version (`typePlain`) and expects every string the steps write to read back as
itself. The driver reads each written file as the agent would: yaml parses the
structure only, under its failsafe schema, and `typePlain` types every plain
scalar and key; a scalar PyYAML refuses fails the whole read, as it fails
Hermes, and so does a raw character the agent's reader refuses or, in YAML
1.1, reads as a line break (U+0085, U+2028, U+2029). It also observes
`readYamlConfig`, the reader that add-mcp's list and sync use. The histories
put unquoted version-divergent scalars beside the server map, inside stored
server entries, and in a YAML 1.1 `<<` merge outside the server map. The steps
write strings such as `on`, `0o17`, `1:20`, `=`, `<<`, `.inf`, `a<tab>b`, and
`a<U+2028>b` as `env` or `headers` values, every timestamp shape PyYAML's
resolver accepts, including an empty fraction (`10:00:00.`) and a zone of 24
hours or more (`-35:00`), and header and env names such as `=`, `<<`, `on`,
and `2026-10-23`.

Limits. Document-end markers (`...`), next-line empty mappings
(`mcp_servers:\n  {}`), unquoted YAML 1.1 boolean-like keys (`on`, `yes`, `no`,
`off`, `true`, `false`), and indented comments inside empty maps are excluded
from Y1/Y2 inputs. Unquoted `019`, exponent floats without a dot (`1e3`),
`-.5`, and `y`/`n` are not generated as stored scalars: in YAML 1.1 files
`readYamlConfig` reads them as 19, 1000, -0.5, and `true`/`false`, where PyYAML
reads strings. They are generated as written strings. `<<` merge keys outside
the server map are generated only in YAML 1.1 files: `readYamlConfig` also
merges them in Goose files, and YAML 1.2's core schema has no merge type.
Stored timestamps are generated only as `2026-10-23` and
`2026-10-23T10:00:00Z`.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { isAlias, isMap, isScalar, parseDocument, visit } from "yaml";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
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

/** A value the start file writes unquoted, for the agent's YAML version to type. */
interface Plain {
  readonly plain: string;
}

type StoredValue = string | number | boolean | Plain;

/** What a reader yields for one scalar; a timestamp is its UTC instant, to the millisecond. */
type Typed = string | number | boolean | null | { readonly timestamp: string };

interface StoredServer {
  readonly name: string;
  readonly url: string;
  readonly comment: boolean;
  /** Written unquoted as `env.FLAG`. */
  readonly flag: string | null;
}

interface Step {
  readonly kind: "upsert" | "remove";
  readonly name: string;
  readonly url: string;
  /** The string an upsert writes under `field` (`env` when absent) as `key` (`FLAG` when absent). */
  readonly flag: string | null;
  readonly field?: "env" | "headers";
  readonly key?: string;
}

interface History {
  readonly version: YamlVersion;
  readonly configKey: "mcp_servers" | "extensions";
  readonly filePresent: boolean;
  readonly mapMode: "absent" | "empty-inline" | "entries";
  readonly rest: ReadonlyArray<readonly [string, StoredValue]>;
  /** The unquoted value inside a `<<` merge block outside the server map. */
  readonly merge: string | null;
  readonly servers: ReadonlyArray<StoredServer>;
  readonly topComment: boolean;
  readonly tailComment: boolean;
  readonly steps: ReadonlyArray<Step>;
}

interface MergeBlock {
  readonly anchorKey: string;
  readonly mergingKey: string;
  readonly anchor: ReadonlyArray<readonly [string, StoredValue]>;
  readonly own: ReadonlyArray<readonly [string, StoredValue]>;
}

interface Plan {
  readonly version: YamlVersion;
  readonly configKey: "mcp_servers" | "extensions";
  readonly startText: string | null;
  readonly startServers: ReadonlyArray<{
    readonly name: string;
    readonly url: string;
    readonly flag: string | null;
    readonly marker: number | null;
  }>;
  readonly rest: ReadonlyArray<readonly [string, StoredValue]>;
  readonly merge: MergeBlock | null;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly steps: ReadonlyArray<Step>;
}

interface ExpectedStep {
  readonly servers: ReadonlyArray<readonly [string, Record<string, unknown>]>;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly siblingMarkers: ReadonlyArray<number>;
}

interface Expected {
  readonly document: Record<string, unknown>;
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

/**
 * Scalars the start file stores unquoted. Each one reads the same under the
 * YAML 1.1 type repository, PyYAML, and `readYamlConfig`'s 1.1 schema; most
 * read differently under YAML 1.2.
 */
const PLAIN_TOKENS = [
  "on",
  "off",
  "yes",
  "No",
  "ON",
  "1:20",
  "-1:20",
  "1:20:30",
  "190:20",
  "0:20",
  "1:20.5",
  "2026-10-23",
  "2026-10-23T10:00:00Z",
  "017",
  "0o17",
  "0x1F",
  "1_000",
  "0b101",
  "+12",
  "1.5",
  "~",
  "True",
  "12",
] as const;

/** Strings the steps write; the agent must read each one back as itself. */
const WRITTEN_STRINGS = [
  ...PLAIN_TOKENS,
  "019",
  "1e3",
  "y",
  "n",
  "-.5",
  ".inf",
  "-.inf",
  ".nan",
  "2026-10-23 10:00:00",
  "2026-10-23T10:00:00+02:00",
  "2026-1-2 3:04:05",
  "",
  "plain text",
  "=",
  "<<",
  "a\tb",
  "a\u2028b",
  "a\u2029b",
  "a\u0085b",
  "a\ufffeb",
  "a\uffffb",
  "a\u007fb",
  "a\u009fb",
] as const;

/** Header and env names the steps write as keys; the agent must read each one back as itself. */
const WRITTEN_KEYS = [
  "X-Api-Key",
  "=",
  "<<",
  "on",
  "1:20",
  "2026-10-23",
  "2026-10-23T10:00:00.",
  "a\tb",
  "a\u2028b",
  "a\ufffeb",
] as const;

const product = (parts: ReadonlyArray<ReadonlyArray<string>>) =>
  parts.reduce<ReadonlyArray<string>>(
    (heads, options) => heads.flatMap((h) => options.map((o) => h + o)),
    [""],
  );

/**
 * Written timestamps in every part PyYAML's timestamp resolver varies: one- or
 * two-digit month and day, a `T`, `t`, or blank separator, an optional
 * fraction that may be empty, and an optional zone, which may be blank-led
 * and may be 24 hours or more.
 */
const WRITTEN_TIMESTAMPS = product([
  ["2026-10-23", "2026-1-2"],
  ["T", "t", " ", "  ", "\t"],
  ["10:00:00", "1:02:03"],
  ["", ".", ".5", ".1234567"],
  ["", "Z", " Z", "+5", "-05:30", " +09", "+24", "-35:00"],
]);

const writtenString = fc.oneof(
  { weight: 3, arbitrary: fc.constantFrom(...WRITTEN_STRINGS) },
  { weight: 1, arbitrary: fc.constantFrom(...WRITTEN_TIMESTAMPS) },
);

/** Characters yaml writes raw unless add-mcp escapes them. */
const RAW_IN_YAML_OUTPUT = /[\x7f-\x9f\u2028\u2029\ufffe\uffff]/;

const writtenEntry = (step: Step) =>
  step.flag === null
    ? { url: step.url }
    : {
        url: step.url,
        [step.field ?? "env"]: { [step.key ?? "FLAG"]: step.flag },
      };

const marker = (n: number) => `oracle-yaml-comment-${n}`;

const byKey = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;

const isPlain = (v: StoredValue): v is Plain => typeof v === "object";

function yamlScalar(v: StoredValue): string {
  if (isPlain(v)) return v.plain;
  if (typeof v === "string") return JSON.stringify(v);
  return String(v);
}

type Rule = readonly [RegExp, (s: string) => Typed];

const signed = (s: string, digits: string, radix: number) =>
  (s.startsWith("-") ? -1 : 1) * parseInt(digits.replace(/_/g, ""), radix);

const base60 = (s: string) => {
  const [whole, fraction = ""] = s.replace(/^[-+]/, "").split(".");
  const value =
    whole!
      .split(":")
      .reduce((total, part) => total * 60 + Number(part.replace(/_/g, "")), 0) +
    Number(`0.${fraction.replace(/_/g, "") || "0"}`);
  return s.startsWith("-") ? -value : value;
};

const infinity = (s: string) => (s.startsWith("-") ? -Infinity : Infinity);

const TIMESTAMP_FIELDS =
  /^(\d{4})-(\d\d?)-(\d\d?)(?:(?:[Tt]|[ \t]+)(\d\d?):(\d\d):(\d\d)(?:\.(\d*))?(?:[ \t]*(?:Z|([-+])(\d\d?)(?::(\d\d))?))?)?$/;

/**
 * Built with the UTC setters from the matched fields: a timestamp without a
 * zone is UTC (the 1.1 timestamp type), `new Date` reads the space-separated
 * form as local time, and `Date.UTC` maps years 0-99 to the 1900s. PyYAML's
 * timestamp constructor raises on a date or time out of range and on a zone
 * of 24 hours or more, so the file does not load.
 */
const timestamp = (s: string) => {
  const [, y, mo, d, h, mi, sec, fraction, sign, zh, zm] =
    TIMESTAMP_FIELDS.exec(s)!;
  const fields = [+y!, +mo! - 1, +d!, +(h ?? 0), +(mi ?? 0), +(sec ?? 0)];
  const [year = 0, month = 0, day = 0, hour = 0, minute = 0, second = 0] =
    fields;
  const ms = Number((fraction ?? "").slice(0, 3).padEnd(3, "0"));
  const offset =
    sign === undefined
      ? 0
      : (sign === "-" ? -1 : 1) * (Number(zh) * 60 + Number(zm ?? 0));
  const local = new Date(0);
  local.setUTCFullYear(year, month, day);
  local.setUTCHours(hour, minute, second);
  const read = [
    local.getUTCFullYear(),
    local.getUTCMonth(),
    local.getUTCDate(),
    local.getUTCHours(),
    local.getUTCMinutes(),
    local.getUTCSeconds(),
  ];
  if (!isDeepStrictEqual(read, fields) || Math.abs(offset) >= 24 * 60)
    throw new Error(`PyYAML's timestamp constructor refuses ${s}`);
  return {
    timestamp: new Date(local.getTime() + ms - offset * 60_000).toISOString(),
  };
};

/**
 * PyYAML's implicit resolvers, the reader Hermes uses. They follow the YAML
 * 1.1 type repository (yaml.org/type) with two differences: `y`, `Y`, `n`,
 * and `N` stay strings, and a float needs a digit before its dot unless it is
 * unsigned (`.5` is a float, `-.5` a string). Base 60 needs a first digit 1-9
 * (Decision by Andre Landgraf (GitHub andrelandgraf), 2026-10-23: Hermes files
 * follow PyYAML's sexagesimal rule (#137)). PyYAML resolves a plain `=` to
 * the 1.1 `value` type and a plain `<<` to the `merge` type in any position,
 * and its safe loader refuses both as values. Its scanner ends a plain scalar
 * at a tab and then finds no token.
 */
const YAML_11: ReadonlyArray<Rule> = [
  [
    /\t/,
    (s) => {
      throw new Error(
        `PyYAML's scanner refuses a tab inside the plain scalar ${JSON.stringify(s)}`,
      );
    },
  ],
  [/^(?:~|null|Null|NULL|)$/, () => null],
  [/^(?:yes|Yes|YES|true|True|TRUE|on|On|ON)$/, () => true],
  [/^(?:no|No|NO|false|False|FALSE|off|Off|OFF)$/, () => false],
  [/^[-+]?0b[01_]+$/, (s) => signed(s, s.replace(/^[-+]?0b/, ""), 2)],
  [/^[-+]?0[0-7_]+$/, (s) => signed(s, s.replace(/^[-+]/, ""), 8)],
  [/^[-+]?(?:0|[1-9][0-9_]*)$/, (s) => signed(s, s.replace(/^[-+]/, ""), 10)],
  [/^[-+]?0x[0-9a-fA-F_]+$/, (s) => signed(s, s.replace(/^[-+]?0x/, ""), 16)],
  [/^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/, base60],
  [/^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*$/, base60],
  [
    /^(?:[-+]?[0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*)(?:[eE][-+][0-9]+)?$/,
    (s) => Number(s.replace(/_/g, "")),
  ],
  [/^[-+]?\.(?:inf|Inf|INF)$/, infinity],
  [/^\.(?:nan|NaN|NAN)$/, () => NaN],
  [/^\d{4}-\d\d-\d\d$/, timestamp],
  [
    /^\d{4}-\d\d?-\d\d?(?:[Tt]|[ \t]+)\d\d?:\d\d:\d\d(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d\d?(?::\d\d)?))?$/,
    timestamp,
  ],
  [
    /^(?:=|<<)$/,
    (s) => {
      throw new Error(
        `PyYAML's safe loader refuses an unquoted ${s} (the YAML 1.1 ${s === "=" ? "value" : "merge"} type)`,
      );
    },
  ],
];

/** YAML 1.2.2 §10.3.2, the core schema's tag resolution. */
const YAML_12: ReadonlyArray<Rule> = [
  [/^(?:~|null|Null|NULL|)$/, () => null],
  [/^(?:true|True|TRUE)$/, () => true],
  [/^(?:false|False|FALSE)$/, () => false],
  [/^[-+]?[0-9]+$/, Number],
  [/^0o[0-7]+$/, (s) => parseInt(s.slice(2), 8)],
  [/^0x[0-9a-fA-F]+$/, (s) => parseInt(s.slice(2), 16)],
  [/^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?$/, Number],
  [/^[-+]?\.(?:inf|Inf|INF)$/, infinity],
  [/^\.(?:nan|NaN|NAN)$/, () => NaN],
];

/** The value an agent reads for an unquoted scalar; anything no rule matches is a string. */
function typePlain(source: string, version: YamlVersion): Typed {
  const rule = (version === "1.1" ? YAML_11 : YAML_12).find(([pattern]) =>
    pattern.test(source),
  );
  return rule ? rule[1](source) : source;
}

/** How the agent reads a written string if it lands unquoted. */
function unquotedRead(
  source: string,
  version: YamlVersion,
): "itself" | "retyped" | "refused" {
  try {
    return typePlain(source, version) === source ? "itself" : "retyped";
  } catch {
    return "refused";
  }
}

const divergent = (source: string) =>
  !isDeepStrictEqual(typePlain(source, "1.1"), typePlain(source, "1.2"));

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
        fc.record({ plain: fc.constantFrom(...PLAIN_TOKENS) }),
      ),
    ),
    { selector: (e) => e[0], maxLength: 3 },
  ),
  merge: fc.option(fc.constantFrom(...PLAIN_TOKENS)),
  servers: fc.uniqueArray(
    fc.record({
      name: fc.constantFrom(...SAFE_NAMES),
      url: fc.constantFrom(...YAML_URLS),
      comment: fc.boolean(),
      flag: fc.option(fc.constantFrom(...PLAIN_TOKENS)),
    }),
    { selector: (s) => s.name, maxLength: 3 },
  ),
  topComment: fc.boolean(),
  tailComment: fc.boolean(),
  steps: fc.array(
    fc.record(
      {
        kind: fc.constantFrom("upsert" as const, "remove" as const),
        name: fc.constantFrom(...SAFE_NAMES),
        url: fc.constantFrom(...YAML_URLS),
        flag: fc.option(writtenString),
        field: fc.constantFrom("env" as const, "headers" as const),
        key: fc.constantFrom(...WRITTEN_KEYS),
      },
      { requiredKeys: ["kind", "name", "url", "flag"] },
    ),
    { minLength: 1, maxLength: 4 },
  ),
});

/** A merge block exists only in YAML 1.1 files (see the limits). */
function mergeBlock(history: History): MergeBlock | null {
  if (history.merge === null || history.version !== "1.1") return null;
  return {
    anchorKey: "defaults",
    mergingKey: "profile",
    anchor: [
      ["model", "gpt-4"],
      ["stream", { plain: history.merge }],
    ],
    own: [["model", "claude"]],
  };
}

function resolve(history: History): Plan {
  if (!history.filePresent) {
    return {
      version: history.version,
      configKey: history.configKey,
      startText: null,
      startServers: [],
      rest: [],
      merge: null,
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
  const merge = mergeBlock(history);
  if (merge) {
    lines.push(`${merge.anchorKey}: &${merge.anchorKey}`);
    for (const [k, v] of merge.anchor) lines.push(`  ${k}: ${yamlScalar(v)}`);
    lines.push(`${merge.mergingKey}:`, `  <<: *${merge.anchorKey}`);
    for (const [k, v] of merge.own) lines.push(`  ${k}: ${yamlScalar(v)}`);
  }

  const startServers: Array<Plan["startServers"][number]> = [];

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
      if (s.flag !== null) lines.push("    env:", `      FLAG: ${s.flag}`);
      startServers.push({ name: s.name, url: s.url, flag: s.flag, marker: m });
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
    merge,
    outsideMarkers,
    steps: history.steps,
  };
}

/**
 * A stored value reads as its agent's YAML version types it; a quoted one
 * stays a string. A YAML 1.1 merge gives the merging map the anchored keys,
 * and its own keys win (the 1.1 merge type). An upsert replaces the whole
 * entry, and its strings read back as written: the agent's version decides
 * how they must be written, not what they mean (Decision by Andre Landgraf
 * (GitHub andrelandgraf), 2026-10-23: new entries are serialized in the
 * agent's YAML version (#137)).
 */
function model(plan: Plan): Expected {
  const read = (v: StoredValue) =>
    isPlain(v) ? typePlain(v.plain, plan.version) : v;
  const map = (entries: ReadonlyArray<readonly [string, StoredValue]>) =>
    Object.fromEntries(entries.map(([k, v]) => [k, read(v)]));
  const document: Record<string, unknown> = map(plan.rest);
  if (plan.merge) {
    const anchor = map(plan.merge.anchor);
    document[plan.merge.anchorKey] = anchor;
    document[plan.merge.mergingKey] = { ...anchor, ...map(plan.merge.own) };
  }

  const entry = (url: string, flag: Typed | undefined) =>
    flag === undefined ? { url } : { url, env: { FLAG: flag } };
  const installed = new Map<
    string,
    { entry: Record<string, unknown>; marker: number | null }
  >(
    plan.startServers.map((s) => [
      s.name,
      {
        entry: entry(
          s.url,
          s.flag === null ? undefined : typePlain(s.flag, plan.version),
        ),
        marker: s.marker,
      },
    ]),
  );
  const steps = plan.steps.map((step) => {
    if (step.kind === "upsert") {
      installed.set(step.name, { entry: writtenEntry(step), marker: null });
    } else {
      installed.delete(step.name);
    }
    return {
      servers: [...installed.entries()]
        .map(([k, v]) => [k, v.entry] as const)
        .sort(byKey),
      outsideMarkers: plan.outsideMarkers,
      siblingMarkers: [...installed.values()]
        .flatMap((v) => (v.marker === null ? [] : [v.marker]))
        .sort((a, b) => a - b),
    };
  });
  return { document, steps };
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
  divergentOutside: "version-divergent plain scalar outside server map",
  divergentStored: "version-divergent plain scalar in stored server",
  retypedWrite: "written string that reads as another type unquoted",
  refusedWrite: "written string the agent refuses unquoted",
  rawWrite: "written string holding a character yaml writes raw",
  headersWrite: "written headers map",
  retypedKey: "written key that reads as another type or is refused unquoted",
  mergeKeyWrite: "written key <<",
  mergeOutside: "merge key outside server map",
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
  if (plan.merge) s.add(STATES.mergeOutside);
  const outsidePlain = [
    ...plan.rest.map(([, v]) => v),
    ...(plan.merge?.anchor.map(([, v]) => v) ?? []),
  ].flatMap((v) => (isPlain(v) ? [v.plain] : []));
  if (outsidePlain.some(divergent)) s.add(STATES.divergentOutside);
  if (plan.startServers.some((x) => x.flag !== null && divergent(x.flag)))
    s.add(STATES.divergentStored);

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
      if (step.flag !== null) {
        const read = unquotedRead(step.flag, plan.version);
        if (read !== "itself") s.add(STATES.retypedWrite);
        if (read === "refused") s.add(STATES.refusedWrite);
        const key = step.key ?? "FLAG";
        if ([step.flag, key].some((x) => RAW_IN_YAML_OUTPUT.test(x)))
          s.add(STATES.rawWrite);
        if (step.field === "headers") s.add(STATES.headersWrite);
        if (unquotedRead(key, plan.version) !== "itself")
          s.add(STATES.retypedKey);
        if (key === "<<") s.add(STATES.mergeKeyWrite);
      }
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

/** PyYAML's reader refuses these anywhere in a file; YAML 1.2.2 §5.1 leaves them out of c-printable. */
const NON_PRINTABLE = /[\x7f-\x84\x86-\x9f\ufffe\uffff]/;

/** Line breaks in YAML 1.1 (§5.4) and to PyYAML; ordinary characters in YAML 1.2. */
const YAML_11_BREAK = /[\x85\u2028\u2029]/;

const codePoint = (c: string) =>
  `U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;

/**
 * Reads a file as the agent would. yaml supplies only the structure (its
 * failsafe schema keeps every scalar a string, and resolves `<<` merges in
 * YAML 1.1, which has the merge type); `typePlain` types each unquoted value.
 * An unquoted key must type as the same string, except a YAML 1.1 `<<`, which
 * PyYAML takes as a merge key and refuses unless it merges a mapping.
 */
function readAsAgent(text: string, version: YamlVersion): unknown {
  const unprintable = NON_PRINTABLE.exec(text);
  if (unprintable)
    throw new Error(
      `the agent's reader refuses a raw ${codePoint(unprintable[0])}`,
    );
  const lineBreak = version === "1.1" ? YAML_11_BREAK.exec(text) : null;
  if (lineBreak)
    throw new Error(
      `PyYAML reads a raw ${codePoint(lineBreak[0])} inside a scalar as a line break`,
    );
  const doc = parseDocument(text, {
    version,
    schema: "failsafe",
    merge: version === "1.1",
  });
  const [error] = doc.errors;
  if (error) throw new Error(`${error.code}: ${error.message}`);
  const isMergeKey = (node: unknown) =>
    version === "1.1" &&
    isScalar(node) &&
    node.type === "PLAIN" &&
    node.value === "<<";
  visit(doc, {
    Pair(_, pair) {
      if (isMergeKey(pair.key) && !isAlias(pair.value) && !isMap(pair.value))
        throw new Error("PyYAML refuses a << merge key that merges a scalar");
    },
    Scalar(key, node) {
      if (node.tag || node.type !== "PLAIN" || typeof node.value !== "string")
        return;
      if (key !== "key") {
        node.value = typePlain(node.value, version);
      } else if (!isMergeKey(node)) {
        const typed = typePlain(node.value, version);
        if (typed !== node.value)
          throw new Error(
            `the agent reads the key ${JSON.stringify(node.value)} as ${JSON.stringify(typed)}`,
          );
      }
    },
  });
  return doc.toJS();
}

/** yaml returns a 1.1 timestamp as a Date, which is not observation data. */
function asData(value: unknown): unknown {
  if (value instanceof Date) return { timestamp: value.toISOString() };
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, asData(v)]),
    );
  return value;
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** `edit` rewrites the file after each production call, for calibrations only. */
const driverWith =
  (edit?: (text: string) => string) =>
  async (plan: Plan, observe: (checkpoint: string, value: unknown) => void) => {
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
              { [plan.configKey]: { [step.name]: writtenEntry(step) } },
              plan.configKey,
              plan.version,
            );
          } else {
            removeYamlConfigKey(path, plan.configKey, step.name, plan.version);
          }
        } catch (err) {
          threw = (err instanceof Error ? err.message : String(err)).replaceAll(
            dir,
            "<dir>",
          );
        }
        if (edit && existsSync(path))
          writeFileSync(path, edit(readFileSync(path, "utf-8")));

        const exists = existsSync(path);
        let parsed: Record<string, unknown> | undefined;
        let readBack: Record<string, unknown> | undefined;
        let parseError: string | undefined;
        let markers: ReadonlyArray<number> = [];
        if (exists) {
          const raw = readFileSync(path, "utf-8");
          markers = extractMarkers(raw);
          try {
            parsed = asRecord(readAsAgent(raw, plan.version));
            readBack = asRecord(asData(readYamlConfig(path, plan.version)));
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
  };

const driver = driverWith();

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
        `the agent cannot read the written file: ${rec.parseError}`,
        lawName,
        { actual: rec.parseError, expected: "valid YAML" },
      );
    }

    const parsed = rec.parsed ?? {};
    const expectedServersObj = Object.fromEntries(exp.servers);
    const hasConfigKey = Object.prototype.hasOwnProperty.call(
      parsed,
      plan.configKey,
    );
    const expectedDoc =
      exp.servers.length === 0 && !hasConfigKey
        ? expected.document
        : { ...expected.document, [plan.configKey]: expectedServersObj };

    const docDiff = differs(
      `step ${i} document`,
      lawName,
      parsed,
      expectedDoc,
      "the agent's YAML version does not read the expected keys and servers",
    );
    if (docDiff) return docDiff;

    const readBack = rec.readBack ?? {};
    const readHasConfigKey = Object.prototype.hasOwnProperty.call(
      readBack,
      plan.configKey,
    );
    const expectedReadDoc =
      exp.servers.length === 0 && !readHasConfigKey
        ? expected.document
        : { ...expected.document, [plan.configKey]: expectedServersObj };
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
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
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
    build: (base): History => ({
      ...base,
      version: "1.2",
      configKey: "extensions",
      filePresent: true,
      mapMode: "empty-inline",
      topComment: true,
      tailComment: true,
      rest: [["provider", "anthropic"]],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 upsert into file without server map",
    enters: [STATES.v11, STATES.mapAbsent, STATES.upsertNew],
    build: (base): History => ({
      ...base,
      version: "1.1",
      filePresent: true,
      mapMode: "absent",
      rest: [["model", "gpt-4"]],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "replace existing server beside commented sibling",
    enters: [STATES.upsertExisting, STATES.siblingComment],
    build: (base): History => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        {
          name: "keep",
          url: "https://example.com/mcp",
          comment: true,
          flag: null,
        },
        {
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          comment: false,
          flag: null,
        },
      ],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://new.example/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "remove present server beside commented sibling",
    enters: [STATES.removePresent, STATES.siblingComment],
    build: (base): History => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        {
          name: "keep",
          url: "https://example.com/mcp",
          comment: true,
          flag: null,
        },
        {
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          comment: false,
          flag: null,
        },
      ],
      steps: [
        {
          kind: "remove",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "remove absent server and empty the map",
    enters: [STATES.removeAbsent, STATES.mapEmptied],
    build: (base): History => ({
      ...base,
      filePresent: true,
      mapMode: "entries",
      servers: [
        {
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          comment: false,
          flag: null,
        },
      ],
      steps: [
        {
          kind: "remove",
          name: "github",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
        {
          kind: "remove",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes retyped strings beside plain scalars and a merge key",
    enters: [
      STATES.v11,
      STATES.divergentOutside,
      STATES.divergentStored,
      STATES.retypedWrite,
      STATES.mergeOutside,
      STATES.upsertNew,
      STATES.removePresent,
    ],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: true,
      mapMode: "entries",
      rest: [
        ["debug", { plain: "on" }],
        ["max_tokens", { plain: "1:20" }],
      ],
      merge: "2026-10-23",
      servers: [
        {
          name: "keep",
          url: "https://example.com/mcp",
          comment: true,
          flag: "017",
        },
      ],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "on",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "1:20",
        },
        {
          kind: "remove",
          name: "keep",
          url: "https://example.com/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "YAML 1.2 writes retyped strings beside plain scalars",
    enters: [
      STATES.v12,
      STATES.divergentOutside,
      STATES.divergentStored,
      STATES.retypedWrite,
      STATES.upsertNew,
      STATES.removePresent,
    ],
    build: (base): History => ({
      ...base,
      version: "1.2",
      configKey: "extensions",
      filePresent: true,
      mapMode: "entries",
      rest: [
        ["debug", { plain: "on" }],
        ["theme", { plain: "017" }],
      ],
      servers: [
        {
          name: "keep",
          url: "https://example.com/mcp",
          comment: false,
          flag: "1:20",
        },
      ],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "0o17",
        },
        {
          kind: "remove",
          name: "keep",
          url: "https://example.com/mcp",
          flag: null,
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes strings PyYAML refuses unquoted",
    enters: [
      STATES.v11,
      STATES.refusedWrite,
      STATES.retypedWrite,
      STATES.upsertNew,
      STATES.siblingComment,
    ],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: true,
      mapMode: "entries",
      servers: [
        {
          name: "keep",
          url: "https://example.com/mcp",
          comment: true,
          flag: "on",
        },
      ],
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "=",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "<<",
        },
        {
          kind: "upsert",
          name: "srv-2",
          url: "https://new.example/mcp",
          flag: "a\tb",
        },
        {
          kind: "upsert",
          name: "my_server",
          url: "https://updated.example/mcp",
          flag: "2026-1-2 1:02:03-35:00",
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes PyYAML timestamps",
    enters: [
      STATES.v11,
      STATES.fileAbsent,
      STATES.retypedWrite,
      STATES.upsertNew,
    ],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "2026-10-23t10:00:00.",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "2026-10-23 10:00:00. Z",
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes header and env names PyYAML does not read as strings unquoted",
    enters: [
      STATES.v11,
      STATES.fileAbsent,
      STATES.upsertNew,
      STATES.headersWrite,
      STATES.retypedKey,
      STATES.mergeKeyWrite,
    ],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "plain text",
          field: "headers",
          key: "<<",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "plain text",
          field: "env",
          key: "=",
        },
        {
          kind: "upsert",
          name: "srv-2",
          url: "https://new.example/mcp",
          flag: "plain text",
          field: "headers",
          key: "on",
        },
        {
          kind: "upsert",
          name: "my_server",
          url: "https://updated.example/mcp",
          flag: "plain text",
          field: "env",
          key: "2026-10-23T10:00:00.",
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes characters yaml writes raw",
    enters: [
      STATES.v11,
      STATES.fileAbsent,
      STATES.upsertNew,
      STATES.headersWrite,
      STATES.rawWrite,
    ],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "a\u2028b",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "a\u0085b",
          field: "headers",
          key: "X-Api-Key",
        },
        {
          kind: "upsert",
          name: "srv-2",
          url: "https://new.example/mcp",
          flag: "a\ufffeb",
        },
        {
          kind: "upsert",
          name: "my_server",
          url: "https://updated.example/mcp",
          flag: "a\u2029b",
          field: "headers",
          key: "a\u2028b",
        },
      ],
    }),
  },
  {
    name: "YAML 1.1 writes DEL and a C1 control",
    enters: [STATES.v11, STATES.fileAbsent, STATES.upsertNew, STATES.rawWrite],
    build: (base): History => ({
      ...base,
      version: "1.1",
      configKey: "mcp_servers",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "a\u007fb",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "a\u009fb",
        },
      ],
    }),
  },
  {
    name: "YAML 1.2 writes a << header name and a U+FFFE value",
    enters: [
      STATES.v12,
      STATES.fileAbsent,
      STATES.upsertNew,
      STATES.headersWrite,
      STATES.mergeKeyWrite,
      STATES.rawWrite,
    ],
    build: (base): History => ({
      ...base,
      version: "1.2",
      configKey: "extensions",
      filePresent: false,
      steps: [
        {
          kind: "upsert",
          name: "neon",
          url: "https://mcp.neon.tech/mcp",
          flag: "plain text",
          field: "headers",
          key: "<<",
        },
        {
          kind: "upsert",
          name: "github",
          url: "https://api.github.com/mcp",
          flag: "a\ufffeb",
        },
      ],
    }),
  },
];

const replaceStep = (
  trace: ReadonlyArray<Observation>,
  index: number,
  mutate: (obs: StepObs) => StepObs,
): ReadonlyArray<Observation> | undefined => {
  const at = trace.flatMap((o, i) => (o.checkpoint === "step" ? [i] : []))[
    index
  ];
  if (at === undefined) return undefined;
  return trace.map((o, i) =>
    i === at
      ? { checkpoint: o.checkpoint, value: mutate(o.value as StepObs) }
      : o,
  );
};

const RUNS = { runs: 20, fixedSeeds: [20261210], bases: 1 } as const;
const TIMEOUT = 30_000;
const LIMITS =
  "Document-end markers (...), next-line empty mappings (mcp_servers:\\n  {}), unquoted YAML 1.1 boolean-like keys (on/yes/no/off/true/false), and indented comments inside empty server maps are excluded from Y1/Y2 inputs. Unquoted 019, exponent floats without a dot (1e3), -.5, and y/n are not generated as stored scalars: in YAML 1.1 files readYamlConfig reads them as 19, 1000, -0.5, and true/false, where PyYAML reads strings; they are generated as written strings. << merge keys outside the server map are generated only in YAML 1.1 files: readYamlConfig also merges them in Goose files, and YAML 1.2's core schema has no merge type. Stored timestamps are generated only as 2026-10-23 and 2026-10-23T10:00:00Z.";
const VERSION_AUTHORITY =
  "Decision by Andre Landgraf (GitHub andrelandgraf), 2026-10-23: new entries are serialized in the agent's YAML version, 1.1 for Hermes (PyYAML, whose base-60 int needs a first digit 1-9) and 1.2 for Goose, and every other byte stays as written (#137). How each version types an unquoted scalar: PyYAML's implicit resolvers (the YAML 1.1 type repository, yaml.org/type, without y/n booleans and with dot-leading floats unsigned only) for Hermes, and YAML 1.2.2 §10.3.2 (core schema) for Goose.";

const Y1 = "Y1 YAML upsert keeps unrelated data and comments";
const Y2 = "Y2 YAML remove keeps unrelated data and comments";

oracleProperty({
  id: Y1,
  owns: [
    "src/formats/yaml.ts#writeYamlConfig",
    "src/formats/yaml.ts#readYamlConfig",
  ],
  law: {
    statement:
      "For every valid block-style YAML 1.1 or 1.2 config file, writeYamlConfig writes YAML that the agent's YAML version reads as the previous document with only the target server entry replaced and its new strings read back as written, keeps comments outside the server map and inside untouched sibling servers, and readYamlConfig returns that same document.",
    authority: `src/formats/yaml.ts header comment and tests/formats-remove.test.ts YAML preservation tests for Hermes Agent and Goose. ${VERSION_AUTHORITY}`,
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
    checkSteps("upsert", Y1, plan, trace, expected),
  calibrations: [
    {
      name: "outside comment dropped on upsert",
      law: Y1,
      history: {
        constructed:
          "YAML 1.2 upsert into empty inline map with outside comments",
      },
      corrupt: (trace) => replaceStep(trace, 0, (s) => ({ ...s, markers: [] })),
    },
    {
      name: "readYamlConfig mutates server URL while keeping name",
      law: Y1,
      history: {
        constructed: "YAML 1.1 upsert into missing file",
      },
      corrupt: (trace) =>
        replaceStep(trace, 0, (s) => ({
          ...s,
          readBack: {
            ...(s.readBack ?? {}),
            mcp_servers: { neon: { url: "https://corrupted.example/mcp" } },
          },
        })),
    },
    {
      name: "unexpected top-level key added to YAML document",
      law: Y1,
      history: {
        constructed: "YAML 1.1 upsert into missing file",
      },
      corrupt: (trace) =>
        replaceStep(trace, 0, (s) => ({
          ...s,
          parsed: { ...(s.parsed ?? {}), strayKey: true },
        })),
    },
    {
      name: "Hermes reads a new on written unquoted as true",
      law: Y1,
      history: {
        constructed:
          "YAML 1.1 writes retyped strings beside plain scalars and a merge key",
      },
      corrupt: (trace) =>
        replaceStep(trace, 0, (s) => {
          const servers = asRecord(s.parsed?.mcp_servers);
          return {
            ...s,
            parsed: {
              ...(s.parsed ?? {}),
              mcp_servers: {
                ...servers,
                neon: { url: "https://mcp.neon.tech/mcp", env: { FLAG: true } },
              },
            },
          };
        }),
    },
    {
      name: "Hermes file holds an unquoted =",
      law: Y1,
      difference: "value type",
      history: {
        constructed:
          "YAML 1.1 writes retyped strings beside plain scalars and a merge key",
      },
      driver: driverWith((text) => text.replace('FLAG: "on"', "FLAG: =")),
    },
    {
      name: "Hermes file holds an unquoted << value",
      law: Y1,
      difference: "merge type",
      history: {
        constructed:
          "YAML 1.1 writes retyped strings beside plain scalars and a merge key",
      },
      driver: driverWith((text) => text.replace('FLAG: "on"', "FLAG: <<")),
    },
    {
      name: "merged map loses the anchored keys",
      law: Y1,
      history: {
        constructed:
          "YAML 1.1 writes retyped strings beside plain scalars and a merge key",
      },
      corrupt: (trace) =>
        replaceStep(trace, 1, (s) => ({
          ...s,
          readBack: { ...(s.readBack ?? {}), profile: { model: "claude" } },
        })),
    },
  ],
});

oracleProperty({
  id: Y2,
  owns: [
    "src/formats/yaml.ts#removeYamlConfigKey",
    "src/formats/yaml.ts#readYamlConfig",
  ],
  law: {
    statement:
      "For every valid block-style YAML 1.1 or 1.2 config file, removeYamlConfigKey leaves a file that the agent's YAML version reads as the previous document without the target entry, keeps comments outside the server map and inside the remaining entries, readYamlConfig returns that same document, and a missing file stays missing.",
    authority: `src/formats/yaml.ts and tests/formats-remove.test.ts YAML removal tests. ${VERSION_AUTHORITY}`,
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
    checkSteps("remove", Y2, plan, trace, expected),
  calibrations: [
    {
      name: "sibling comment dropped on remove",
      law: Y2,
      history: {
        constructed: "remove present server beside commented sibling",
      },
      corrupt: (trace) => replaceStep(trace, 0, (s) => ({ ...s, markers: [] })),
    },
    {
      name: "readYamlConfig types Goose's unquoted on as true",
      law: Y2,
      history: {
        constructed: "YAML 1.2 writes retyped strings beside plain scalars",
      },
      corrupt: (trace) =>
        replaceStep(trace, 1, (s) => ({
          ...s,
          readBack: { ...(s.readBack ?? {}), debug: true },
        })),
    },
  ],
});

// Y3: refusal of malformed, non-object, or uneditable server maps leaves bytes unchanged.
interface RefuseHistory {
  readonly kind:
    | "malformed"
    | "non-object"
    | "flow-map"
    | "alias-map"
    | "merge-map"
    | "merge-root";
  readonly op: "upsert" | "remove";
  readonly version: YamlVersion;
}

interface RefusePlan extends RefuseHistory {
  readonly body: string;
  /** The server map is one add-mcp does not edit, so the error says to change it by hand. */
  readonly uneditableMap: boolean;
}

const REFUSE_STATES = {
  malformed: "malformed YAML syntax",
  nonObject: "non-object YAML root",
  flowMap: "flow-style server map",
  aliasMap: "aliased server map",
  mergeMap: "server map with merge key",
  mergeRoot: "merge key on the document root",
  opUpsert: "refused upsert",
  opRemove: "refused remove",
} as const;

const refuseArbitrary = fc.record<RefuseHistory>({
  kind: fc.constantFrom(
    "malformed" as const,
    "non-object" as const,
    "flow-map" as const,
    "alias-map" as const,
    "merge-map" as const,
    "merge-root" as const,
  ),
  op: fc.constantFrom("upsert" as const, "remove" as const),
  version: fc.constantFrom("1.1" as const, "1.2" as const),
});

const REFUSE_BODIES: Record<
  RefuseHistory["kind"],
  { readonly body: string; readonly uneditableMap: boolean }
> = {
  malformed: {
    body: "mcp_servers:\n  neon: [unterminated\n",
    uneditableMap: false,
  },
  "non-object": { body: "- item1\n- item2\n", uneditableMap: false },
  "flow-map": {
    body: "mcp_servers: { neon: { url: https://old.example } }\n",
    uneditableMap: true,
  },
  "alias-map": {
    body: "shared: &shared\n  neon:\n    url: https://old.example\nmcp_servers: *shared\n",
    uneditableMap: true,
  },
  "merge-map": {
    body: "shared: &shared\n  keep:\n    url: https://keep.example\nmcp_servers:\n  <<: *shared\n  neon:\n    url: https://old.example\n",
    uneditableMap: true,
  },
  "merge-root": {
    body: "defaults: &defaults\n  model: gpt-4\n<<: *defaults\nmcp_servers:\n  neon:\n    url: https://old.example\n",
    uneditableMap: true,
  },
};

const REFUSE_STATE_OF: Record<RefuseHistory["kind"], string> = {
  malformed: REFUSE_STATES.malformed,
  "non-object": REFUSE_STATES.nonObject,
  "flow-map": REFUSE_STATES.flowMap,
  "alias-map": REFUSE_STATES.aliasMap,
  "merge-map": REFUSE_STATES.mergeMap,
  "merge-root": REFUSE_STATES.mergeRoot,
};

const Y3 =
  "Y3 YAML refuses invalid or uneditable configs without touching bytes";

oracleProperty({
  id: Y3,
  owns: [
    "src/formats/yaml.ts#writeYamlConfig",
    "src/formats/yaml.ts#removeYamlConfigKey",
  ],
  law: {
    statement:
      "On malformed YAML, a non-object root document, or a server map that add-mcp does not edit (a non-empty flow map, an alias, or a map that uses a << merge key on itself or on the document root), writeYamlConfig and removeYamlConfigKey throw an error and leave the file bytes identical; for an uneditable server map the error says to change it by hand.",
    authority:
      'src/formats/yaml.ts refuses uneditable YAML rather than silently rewriting or corrupting user config files. Decision by Andre Landgraf (GitHub andrelandgraf), 2026-10-23: server maps that are aliases, use << merge keys (including on an ancestor), or are non-empty flow maps are refused with "Change it by hand", in Goose files as well as Hermes files (#137).',
    limits:
      "Covers malformed syntax, a sequence root, a non-empty flow-style server map, an aliased server map, and << merge keys on the server map or on the document root. Both agents' server maps are top-level keys, so the root is the only ancestor generated. The error text is checked only for uneditable server maps.",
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
        build: (): RefuseHistory => ({
          kind: "malformed",
          op: "upsert",
          version: "1.1",
        }),
      },
      {
        name: "refuse non-object YAML on remove",
        enters: [REFUSE_STATES.nonObject, REFUSE_STATES.opRemove],
        build: (): RefuseHistory => ({
          kind: "non-object",
          op: "remove",
          version: "1.2",
        }),
      },
      {
        name: "refuse flow-style map on upsert",
        enters: [REFUSE_STATES.flowMap, REFUSE_STATES.opUpsert],
        build: (): RefuseHistory => ({
          kind: "flow-map",
          op: "upsert",
          version: "1.1",
        }),
      },
      {
        name: "refuse aliased server map on remove",
        enters: [REFUSE_STATES.aliasMap, REFUSE_STATES.opRemove],
        build: (): RefuseHistory => ({
          kind: "alias-map",
          op: "remove",
          version: "1.1",
        }),
      },
      {
        name: "refuse aliased Goose server map on upsert",
        enters: [REFUSE_STATES.aliasMap, REFUSE_STATES.opUpsert],
        build: (): RefuseHistory => ({
          kind: "alias-map",
          op: "upsert",
          version: "1.2",
        }),
      },
      {
        name: "refuse merge-key Goose server map on remove",
        enters: [REFUSE_STATES.mergeMap, REFUSE_STATES.opRemove],
        build: (): RefuseHistory => ({
          kind: "merge-map",
          op: "remove",
          version: "1.2",
        }),
      },
      {
        name: "refuse merge-key server map on upsert",
        enters: [REFUSE_STATES.mergeMap, REFUSE_STATES.opUpsert],
        build: (): RefuseHistory => ({
          kind: "merge-map",
          op: "upsert",
          version: "1.1",
        }),
      },
      {
        name: "refuse merge key on the Goose root on upsert",
        enters: [REFUSE_STATES.mergeRoot, REFUSE_STATES.opUpsert],
        build: (): RefuseHistory => ({
          kind: "merge-root",
          op: "upsert",
          version: "1.2",
        }),
      },
      {
        name: "refuse merge key on the root on remove",
        enters: [REFUSE_STATES.mergeRoot, REFUSE_STATES.opRemove],
        build: (): RefuseHistory => ({
          kind: "merge-root",
          op: "remove",
          version: "1.1",
        }),
      },
    ],
  },
  resolve: (h): RefusePlan => ({ ...h, ...REFUSE_BODIES[h.kind] }),
  model: (plan) => ({
    expectedBytes: plan.body,
    byHand: plan.uneditableMap,
  }),
  reached: (plan) => [
    REFUSE_STATE_OF[plan.kind],
    plan.op === "upsert" ? REFUSE_STATES.opUpsert : REFUSE_STATES.opRemove,
  ],
  driver: async (plan, observe) => {
    const dir = mkdtempSync(join(tmpdir(), "add-mcp-yaml-refuse-"));
    try {
      const path = join(dir, "config.yaml");
      writeFileSync(path, plan.body);
      let threw = false;
      let byHand = false;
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
      } catch (err) {
        threw = true;
        byHand =
          err instanceof Error && err.message.includes("Change it by hand");
      }
      observe("result", {
        threw,
        byHand,
        afterBytes: readFileSync(path, "utf-8"),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const rec = trace.find((o) => o.checkpoint === "result")?.value as
      | { threw: boolean; byHand: boolean; afterBytes: string }
      | undefined;
    const diff = differs(
      "refusal",
      Y3,
      rec && { threw: rec.threw, afterBytes: rec.afterBytes },
      { threw: true, afterBytes: expected.expectedBytes },
      "expected throw and byte-identical file",
    );
    if (diff) return diff;
    if (!expected.byHand) return pass;
    return (
      differs(
        "refusal message",
        Y3,
        rec?.byHand,
        true,
        "the refusal of an uneditable server map does not say to change it by hand",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "mutated bytes on refused edit",
      law: Y3,
      history: { constructed: "refuse malformed YAML on upsert" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                checkpoint: o.checkpoint,
                value: { threw: true, byHand: false, afterBytes: "changed" },
              }
            : o,
        ),
    },
    {
      name: "merge-key server map edited instead of refused",
      law: Y3,
      history: { constructed: "refuse merge-key Goose server map on remove" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  threw: false,
                  byHand: false,
                  afterBytes:
                    "shared: &shared\n  keep:\n    url: https://keep.example\nmcp_servers:\n  <<: *shared\n",
                },
              }
            : o,
        ),
    },
    {
      name: "uneditable server map refused without the hand-edit message",
      law: Y3,
      history: { constructed: "refuse aliased server map on remove" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as object), byHand: false },
              }
            : o,
        ),
    },
  ],
});
