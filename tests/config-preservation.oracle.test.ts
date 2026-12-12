/*
This oracle owns the promise that installing or removing one MCP server
changes only that server's entry in the agent's config file. It checks
`upsertServer`, `removeServer`, and `listInstalledServers` on project
installs for Cursor (`.cursor/mcp.json`, JSONC) and for Codex and Grok Build
(`.codex/config.toml`, `.grok/config.toml`).

```ts
upsertServer("cursor", "neon", { type: "http", url }, { local: true, cwd })
// → { success: true }; .cursor/mcp.json now parses to the old data with only mcpServers.neon replaced
removeServer("codex", "neon", { local: true, cwd })
// → { success: true, removed: true }; .codex/config.toml parses to the old data without mcp_servers.neon
await listInstalledServers({ agents: ["grok-build"], cwd })
// → exactly the servers installed so far, each with its stored entry
await listInstalledServers({ cwd })
// → Cursor with no servers when the project has .cursor/ and no .cursor/mcp.json
upsertServer("cursor", "neon", config, { local: true, cwd })
// → every comment outside mcpServers is still in the file, and so is every comment
//   inside other servers' entries when mcpServers does not repeat "neon"
```

Why can't a writer parse the file, merge the server in, and print the result
back? Printing loses what parsing lost. Comments are gone after a parse. A key
named `__proto__` is not an own key after `obj[key] = value`.

Three parts carry the behavior. The server map is `mcpServers` (JSON) or
`mcp_servers` (TOML). The target entry is the one key in it that the call
names. The rest is everything else in the file, the other servers included.
The reference entry is what the same `upsertServer` call writes into an
empty project. Each agent's mapping of the canonical config belongs to
`src/agents.ts`, so the oracle compares against that entry. It does not
recompute the mapping.

The laws, each in its own property:

- L1, upsert keeps the rest. For every readable config file and every server
  name and config, `upsertServer` returns `success: true`, and the file then
  parses to its data before the call with only the target entry set to the
  reference entry. The reference entry carries the caller's `url`, or its
  `command` and `args`. Docs, SDK reference (web/content/docs/03-sdk/01-reference.mdx:22):
  "Reinstalling an existing name replaces the entire entry rather than merging
  fields ... Unrelated servers and config sections are preserved"; CHANGELOG.md:88.
  The exception is a name that is an `Object.prototype` property. Decision by
  Andre Landgraf (GitHub andrelandgraf), 2026-12-02: `upsertServer` refuses
  such a name with `success: false` and an error naming the server, and the
  file is unchanged.
- L2, remove keeps the rest. For every readable config file and every name,
  `removeServer` returns `success: true` and `removed: true` exactly when the
  server map held that name. The file then parses to its data before the
  call without the target entry. A missing file stays missing (reference
  docs line 46; tests/formats-remove.test.ts:65, tests/lib.test.ts:224).
- L3, list follows the file. After every call, `listInstalledServers`,
  with the agent named and with auto-detection, reports the agent with no
  error. It lists exactly the starting servers plus the names upserted and
  not removed since, each with its starting entry or with the reference
  entry of its latest upsert. Auto-detection reports the agent exactly while
  its project directory (`.cursor/`, `.codex/`, `.grok/`) exists, with no
  servers while that directory holds no config file (README.md:121
  "Detects project-level config files (`.cursor/`, `.vscode/`, `.mcp.json`,
  etc.)"; web/content/docs/01-quickstart.mdx:16). A config that cannot be
  read is listed with no servers and its error set (reference docs lines 60
  and 70).
- L4, Cursor keeps comments. For every `.cursor/mcp.json` that jsonc-parser
  reads without error, every comment outside `mcpServers` survives each call,
  and so does every comment inside another server's entry. When `mcpServers`
  already existed, the text before and after its value is byte-identical
  (src/formats/json.ts:159 "Preserves comments and formatting when possible";
  tests/formats-remove.test.ts:114). A map that repeats the call's server
  name is rewritten whole. Decision by Andre Landgraf (GitHub andrelandgraf),
  2026-12-02: `jsonc.modify` edits the first copy and agents read the last,
  so the writer replaces the whole map (#147); CHANGELOG.md:8 says `remove`
  keeps no comment inside that map. Comments inside other entries are not
  owed from that call on; the outside comments, the text around the map,
  and (L1, L2) the other servers' data still are.
- L5, no throw. For every history, `upsertServer` and `removeServer` return
  `{ success, path }` instead of throwing, and `listInstalledServers`
  resolves (README.md:554; reference docs line 40).

L1 to L3 each run as two properties over one domain. The ordinary property
draws printable strings and ordinary keys. The edge-inputs property adds
names and keys that are `Object.prototype` properties (`__proto__`,
`constructor`, `toString`, ...), strings with control characters, and
top-level tables that carry a `type`, `url`, or `command` string. A failure
there names its partition. L4 has one property for comments outside `mcpServers` and one for
comments inside other entries.

How the oracle knows: the history grammar generates a starting file from
data (other top-level keys with strings, numbers, booleans, null in JSON,
homogeneous lists, nested tables; existing servers, some with extra keys; on
Cursor, comments in each slot, compact or expanded entries, and an earlier
copy of the first server's name) and up to four upserts or removes. A
starting file can also be missing, with or without its project directory,
hold only comments, or (TOML) end in an unterminated string. The model walks
the plan and lists the names each step leaves installed and the comments
that must survive. The driver writes the file, calls the public API, and after each
call records the result, the file parsed by `JSON.parse` over
`jsonc.stripComments` (own `__proto__` keys kept) or by `smol-toml`, the
comments present, the text around `mcpServers`, and both list forms. The
check compares each file with the one before the call, changed only at the
target entry. The first file is the plan's own data. L1, L2, and L4's outside-comments
property carry work bounds that hold the writers' shortcuts: no mkdir for an
existing directory, no read of a missing file.

Limits. TOML comments, the TOML type of a number (`1.0` re-written as `1`),
and the spelling of TOML values (hex, exponents) are not checked: no
document promises them for Codex or Grok Build. On Cursor, comments
between two entries and on an entry's line are not generated, because no
document says which entry such a comment belongs to. The whitespace of other
entries inside `mcpServers` is not compared. Apart from the unterminated
TOML string, starting files are well-formed: no malformed JSONC, no root
array, no `mcpServers` of the wrong type, and no dates or integers beyond
2^53. Server urls and commands are never empty. Every server-map entry is a
table: `listInstalledServers` skips null, string, number, and boolean
entries while `removeServer` reports them `removed: true` and deletes them;
array entries, which both list and remove, are not generated either. The `mcpServers` key itself is never repeated: the writers
edit its first copy, or fail when that copy is an array, while
`listInstalledServers` reads the last. What upsert and remove do to an unreadable file is not checked. JSON
starting files hold no `__proto__` key and no server of that name:
jsonc-parser, which add-mcp reads JSON with, drops the key, so `list` cannot
show it. The list's identity and `configPath` fields are not compared.
Global installs, unknown agents, YAML agents, OpenCode, and server names
with lone surrogates are outside this oracle.
*/

// First, before any production module computes its global paths.
import "./home-sandbox.mjs";
import fc from "fast-check";
import * as jsonc from "jsonc-parser";
import { parse as parseToml } from "smol-toml";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  listInstalledServers,
  removeServer,
  upsertServer,
  type McpServerConfig,
} from "../src/lib.js";

// ---------------------------------------------------------------------------
// Agents. The paths and server keys are the project-install locations the
// README's agent table documents.

const AGENTS = {
  cursor: { file: ".cursor/mcp.json", key: "mcpServers", format: "json" },
  codex: { file: ".codex/config.toml", key: "mcp_servers", format: "toml" },
  "grok-build": {
    file: ".grok/config.toml",
    key: "mcp_servers",
    format: "toml",
  },
} as const;
type Agent = keyof typeof AGENTS;
const ALL_AGENTS: ReadonlyArray<Agent> = ["cursor", "codex", "grok-build"];

// Every own property name of Object.prototype in Node 22+.
const PROTOTYPE_NAMES = [
  "__proto__",
  "constructor",
  "toString",
  "toLocaleString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
] as const;
const isPrototypeName = (name: string) =>
  (PROTOTYPE_NAMES as ReadonlyArray<string>).includes(name);

// ---------------------------------------------------------------------------
// Data. Parsed files and model expectations share one encoding: a table is a
// list of [key, value] pairs sorted by key, so a key named `__proto__` stays
// an ordinary key and object key order never matters.

type Data =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Data>
  | { readonly table: ReadonlyArray<readonly [string, Data]> };
type Table = { readonly table: ReadonlyArray<readonly [string, Data]> };

const byKey = (a: readonly [string, unknown], b: readonly [string, unknown]) =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
const table = (entries: ReadonlyArray<readonly [string, Data]>): Table => ({
  table: [...entries].sort(byKey),
});
const isTable = (data: Data | undefined): data is Table =>
  typeof data === "object" && data !== null && !Array.isArray(data);
const lookup = (data: Data | undefined, key: string): Data | undefined =>
  isTable(data) ? data.table.find(([k]) => k === key)?.[1] : undefined;

// Encodes a value that JSON.parse or smol-toml returned.
function encodeParsed(value: unknown): Data {
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return value;
  if (typeof value === "number") return value;
  if (Array.isArray(value)) return value.map(encodeParsed);
  if (Object.prototype.toString.call(value) === "[object Object]")
    return table(
      Object.keys(value as object).map((key) => [
        key,
        encodeParsed((value as Record<string, unknown>)[key]),
      ]),
    );
  return `unencodable ${Object.prototype.toString.call(value)}`;
}

// ---------------------------------------------------------------------------
// History grammar.

type Leaf = string | number | boolean | null;
type Value =
  | Leaf
  | {
      readonly list:
        | ReadonlyArray<string>
        | ReadonlyArray<number>
        | ReadonlyArray<boolean>;
    }
  | { readonly fields: ReadonlyArray<readonly [string, Value]> };

interface StoredServer {
  readonly name: string;
  readonly remote: boolean;
  readonly target: string;
  readonly args: ReadonlyArray<string>;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly extra: ReadonlyArray<readonly [string, Value]>;
  readonly compact: boolean;
  readonly comment: boolean;
}

interface Step {
  readonly upsert: boolean;
  readonly name: string;
  readonly remote: boolean;
  readonly transport: "http" | "sse";
  readonly target: string;
  readonly args: ReadonlyArray<string>;
  readonly pairs: ReadonlyArray<readonly [string, string]>;
}

interface History {
  readonly agent: Agent;
  readonly filePresent: boolean;
  /** Without a config file: whether its project directory (`.cursor/`, ...) exists. */
  readonly directoryPresent: boolean;
  /** "comments only": JSON comments and no members, TOML empty; "unreadable": TOML with a syntax error. */
  readonly body: "data" | "comments only" | "unreadable";
  readonly mapPresent: boolean;
  readonly mapAt: number;
  readonly rest: ReadonlyArray<readonly [string, Value]>;
  readonly servers: ReadonlyArray<StoredServer>;
  /** JSON: the server map starts with an earlier copy of the first server's name. */
  readonly repeatFirst: boolean;
  readonly comments: {
    readonly top: boolean;
    readonly beforeMap: boolean;
    readonly afterMap: boolean;
    readonly end: boolean;
  };
  readonly steps: ReadonlyArray<Step>;
}

const ORDINARY_NAMES = [
  "keep",
  "neon",
  "github",
  "a.b",
  "with space",
  "ünï",
  "0",
  "",
] as const;
const ORDINARY_KEYS = [
  "theme",
  "model",
  "editor",
  "a.b",
  "with space",
  "ünï",
  "0",
] as const;
// Keys that make a table look like a server entry to add-mcp's Copilot
// bare-map detection (src/formats/utils.ts#looksLikeServerEntry).
const SERVER_LIKE_KEYS = ["type", "url", "command"] as const;
const PAIR_KEYS = ["Authorization", "X-Api-Key", "API_KEY"] as const;

// The ordinary partition draws printable strings and keys that cannot make
// a whole file look like a bare server map. The edge partition adds control
// characters, names and keys that shadow Object.prototype, and server-like
// keys. Together they cover the laws' domain; each partition has its own
// properties, so a failure names the partition it comes from.
function grammar(options: { agents: ReadonlyArray<Agent>; edge: boolean }) {
  const unit = options.edge ? ("binary" as const) : ("grapheme" as const);
  const text = fc.string({ unit, maxLength: 6 });
  const target = fc.string({ unit, minLength: 1, maxLength: 8 });
  const edgeNames = options.edge ? [fc.constantFrom(...PROTOTYPE_NAMES)] : [];
  const edgeKeys = options.edge
    ? [fc.constantFrom(...PROTOTYPE_NAMES, ...SERVER_LIKE_KEYS)]
    : [];
  const name = fc.oneof(
    fc.constantFrom(...ORDINARY_NAMES),
    fc.string({ unit, maxLength: 5 }),
    ...edgeNames,
  );
  const key = fc.oneof(
    fc.constantFrom(...ORDINARY_KEYS),
    fc.string({ unit, minLength: 1, maxLength: 4 }),
    ...edgeKeys,
  );
  const leaf: fc.Arbitrary<Leaf> = fc.oneof(
    text,
    fc.integer({ min: -1_000_000, max: 1_000_000 }),
    fc.double({ min: -1_000_000, max: 1_000_000, noNaN: true }),
    fc.boolean(),
    fc.constant(null),
  );
  const list: fc.Arbitrary<Value> = fc.oneof(
    fc.record({ list: fc.array(text, { maxLength: 3 }) }),
    fc.record({
      list: fc.array(fc.integer({ min: -1000, max: 1000 }), { maxLength: 3 }),
    }),
    fc.record({ list: fc.array(fc.boolean(), { maxLength: 2 }) }),
  );
  const fields = (value: fc.Arbitrary<Value>) =>
    fc.uniqueArray(fc.tuple(key, value), {
      selector: (entry) => entry[0],
      maxLength: 3,
    });
  const depth0: fc.Arbitrary<Value> = fc.oneof(leaf, list);
  const depth1: fc.Arbitrary<Value> = fc.oneof(
    leaf,
    list,
    fc.record({ fields: fields(depth0) }),
  );
  const value: fc.Arbitrary<Value> = fc.oneof(
    leaf,
    list,
    fc.record({ fields: fields(depth1) }),
  );
  const pairs = fc.uniqueArray(fc.tuple(fc.constantFrom(...PAIR_KEYS), text), {
    selector: (entry) => entry[0],
    maxLength: 2,
  });
  const server: fc.Arbitrary<StoredServer> = fc.record({
    name,
    remote: fc.boolean(),
    target,
    args: fc.array(text, { maxLength: 2 }),
    headers: pairs,
    extra: fields(depth0),
    compact: fc.boolean(),
    comment: fc.boolean(),
  });
  const step: fc.Arbitrary<Step> = fc.record({
    upsert: fc.boolean(),
    name,
    remote: fc.boolean(),
    transport: fc.constantFrom("http" as const, "sse" as const),
    target,
    args: fc.array(text, { maxLength: 2 }),
    pairs,
  });
  // Most real configs exist and already hold a server map; the absent cases
  // stay reachable and have constructed histories of their own.
  const mostly = fc.oneof(
    { weight: 4, arbitrary: fc.constant(true) },
    { weight: 1, arbitrary: fc.constant(false) },
  );
  return fc.record({
    agent: fc.constantFrom(...options.agents),
    filePresent: mostly,
    directoryPresent: fc.boolean(),
    body: fc.oneof(
      { weight: 8, arbitrary: fc.constant("data" as const) },
      { weight: 1, arbitrary: fc.constant("comments only" as const) },
      { weight: 1, arbitrary: fc.constant("unreadable" as const) },
    ),
    mapPresent: mostly,
    mapAt: fc.nat({ max: 3 }),
    rest: fields(value),
    servers: fc.uniqueArray(server, { selector: (s) => s.name, maxLength: 3 }),
    repeatFirst: fc.oneof(
      { weight: 3, arbitrary: fc.constant(false) },
      { weight: 1, arbitrary: fc.constant(true) },
    ),
    comments: fc.record({
      top: fc.boolean(),
      beforeMap: fc.boolean(),
      afterMap: fc.boolean(),
      end: fc.boolean(),
    }),
    steps: fc.array(step, { minLength: 1, maxLength: 4 }),
  });
}

// ---------------------------------------------------------------------------
// Plan: the starting file as text and as data, and the calls.

type PlanStep =
  | {
      readonly kind: "upsert";
      readonly name: string;
      readonly config: McpServerConfig;
      readonly anchor: Readonly<Record<string, Data>>;
    }
  | { readonly kind: "remove"; readonly name: string };

interface Plan {
  readonly agent: Agent;
  /** `readable: false` is a TOML file with a syntax error; its data is not known. */
  readonly start: null | {
    readonly text: string;
    readonly data: Data;
    readonly readable: boolean;
  };
  /** No config file, but its project directory exists. */
  readonly directoryOnly: boolean;
  /** A name the starting server map holds twice; the later copy is the entry. */
  readonly repeated: string | undefined;
  readonly servers: ReadonlyArray<{
    readonly name: string;
    readonly entry: Data;
    readonly markers: ReadonlyArray<number>;
  }>;
  readonly mapPresent: boolean;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly restKeys: ReadonlyArray<string>;
  readonly steps: ReadonlyArray<PlanStep>;
}

// TOML has no null, so a TOML plan drops null values; JSON text has no -0.
function normalize(value: Value, toml: boolean): Value | undefined {
  if (value === null) return toml ? undefined : null;
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
  if (typeof value !== "object") return value;
  if ("list" in value) return value;
  return { fields: normalizeFields(value.fields, toml) };
}
function normalizeFields(
  fields: ReadonlyArray<readonly [string, Value]>,
  toml: boolean,
): ReadonlyArray<readonly [string, Value]> {
  // jsonc-parser, which add-mcp reads JSON with, drops a `__proto__` key, so
  // JSON plans hold none (a stated limit).
  return fields.flatMap(([k, v]) => {
    const n = normalize(v, toml);
    return n === undefined || (!toml && k === "__proto__")
      ? []
      : [[k, n] as const];
  });
}

function valueData(value: Value): Data {
  if (value === null || typeof value !== "object") return value;
  if ("list" in value) return [...value.list];
  return table(value.fields.map(([k, v]) => [k, valueData(v)]));
}

function storedFields(
  server: StoredServer,
  toml: boolean,
): ReadonlyArray<readonly [string, Value]> {
  const own: Array<readonly [string, Value]> = server.remote
    ? [["url", server.target]]
    : [
        ["command", server.target],
        ["args", { list: server.args }],
      ];
  if (server.remote && server.headers.length > 0)
    own.push(["headers", { fields: server.headers }]);
  const taken = new Set(own.map(([k]) => k));
  return [
    ...own,
    ...normalizeFields(server.extra, toml).filter(([k]) => !taken.has(k)),
  ];
}

const jsonString = (s: string) => JSON.stringify(s);
function jsonValue(value: Value): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if ("list" in value) return JSON.stringify(value.list);
  return `{ ${value.fields.map(([k, v]) => `${jsonString(k)}: ${jsonValue(v)}`).join(", ")} }`;
}

const tomlString = (s: string) =>
  JSON.stringify(s).replace(/\u007f/g, "\\u007F");
const tomlKey = (k: string) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));
function tomlValue(value: Value): string {
  if (typeof value === "string") return tomlString(value);
  if (typeof value === "number")
    return Number.isSafeInteger(value)
      ? String(value)
      : /[.e]/.test(String(value))
        ? String(value)
        : `${value}.0`;
  if (typeof value === "boolean") return String(value);
  if (value === null) throw new Error("oracle setup: null has no TOML form");
  if ("list" in value)
    return `[${value.list.map((v) => tomlValue(v)).join(", ")}]`;
  return `{ ${value.fields.map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`).join(", ")} }`;
}

const marker = (n: number) => `oracle-comment-${n}`;

function resolve(history: History): Plan {
  const spec = AGENTS[history.agent];
  const toml = spec.format === "toml";
  const rest = normalizeFields(history.rest, toml).filter(
    ([k]) => k !== spec.key,
  );
  const servers = history.servers
    .filter((s) => toml || s.name !== "__proto__")
    .map((s) => ({ server: s, fields: storedFields(s, toml) }));
  const steps: ReadonlyArray<PlanStep> = history.steps.map((step) => {
    if (!step.upsert) return { kind: "remove", name: step.name };
    const pairs = Object.fromEntries(step.pairs);
    const config: McpServerConfig = step.remote
      ? {
          type: step.transport,
          url: step.target,
          ...(step.pairs.length > 0 ? { headers: pairs } : {}),
        }
      : {
          command: step.target,
          args: [...step.args],
          ...(step.pairs.length > 0 ? { env: pairs } : {}),
        };
    const anchor: Record<string, Data> = step.remote
      ? { url: step.target }
      : { command: step.target, args: [...step.args] };
    return { kind: "upsert", name: step.name, config, anchor };
  });
  if (history.filePresent && history.body === "comments only") {
    const comments = toml
      ? []
      : [
          ...(history.comments.top ? [`// ${marker(0)}`] : []),
          ...(history.comments.end
            ? [`/* ${marker(history.comments.top ? 1 : 0)} */`]
            : []),
        ];
    return {
      agent: history.agent,
      start: {
        text: comments.map((c) => `${c}\n`).join(""),
        data: table([]),
        readable: true,
      },
      directoryOnly: false,
      repeated: undefined,
      servers: [],
      mapPresent: false,
      outsideMarkers: comments.map((_, i) => i),
      restKeys: [],
      steps,
    };
  }
  // TOML refuses a repeated key, so only a JSON map repeats a name.
  const repeated =
    !toml && history.mapPresent && history.repeatFirst
      ? servers[0]?.server.name
      : undefined;
  const serverMarkers: Array<ReadonlyArray<number>> = [];
  const outsideMarkers: Array<number> = [];
  let next = 0;
  let body: string;
  if (toml) {
    const scalars = rest.filter(
      ([, v]) => !(typeof v === "object" && v !== null && "fields" in v),
    );
    const sections = rest.filter(
      ([, v]) => typeof v === "object" && v !== null && "fields" in v,
    );
    const lines = scalars.map(([k, v]) => `${tomlKey(k)} = ${tomlValue(v)}`);
    for (const [k, v] of sections) {
      lines.push("", `[${tomlKey(k)}]`);
      if (typeof v === "object" && v !== null && "fields" in v)
        for (const [fk, fv] of v.fields)
          lines.push(`${tomlKey(fk)} = ${tomlValue(fv)}`);
    }
    if (history.mapPresent) {
      if (servers.length === 0) lines.push("", `[${spec.key}]`);
      for (const { server, fields } of servers) {
        lines.push("", `[${spec.key}.${tomlKey(server.name)}]`);
        for (const [fk, fv] of fields)
          lines.push(`${tomlKey(fk)} = ${tomlValue(fv)}`);
      }
    }
    for (const _ of servers) serverMarkers.push([]);
    body = `${lines.join("\n")}\n`;
  } else {
    const members = rest.map(([k, v]) => `  ${jsonString(k)}: ${jsonValue(v)}`);
    const head: Array<string> = ["{"];
    if (history.comments.top) {
      outsideMarkers.push(next);
      head.push(`  // ${marker(next++)}`);
    }
    if (history.mapPresent) {
      const entries = servers.map(({ server, fields }) => {
        const inside: Array<number> = [];
        const parts = fields.map(
          ([fk, fv]) => `${jsonString(fk)}: ${jsonValue(fv)}`,
        );
        let entry: string;
        if (server.compact) {
          const comment = server.comment ? `/* ${marker(next)} */ ` : "";
          if (server.comment) inside.push(next++);
          entry = `    ${jsonString(server.name)}: { ${comment}${parts.join(", ")} }`;
        } else {
          const comment = server.comment ? `      // ${marker(next)}\n` : "";
          if (server.comment) inside.push(next++);
          entry = `    ${jsonString(server.name)}: {\n${comment}${parts.map((p) => `      ${p}`).join(",\n")}\n    }`;
        }
        serverMarkers.push(inside);
        return entry;
      });
      // The earlier copy differs from the entry, so a reader or writer that
      // takes the first copy shows in the list or the file.
      if (repeated !== undefined)
        entries.unshift(
          `    ${jsonString(repeated)}: {\n      "url": "earlier copy"\n    }`,
        );
      const map =
        entries.length === 0 ? "{}" : `{\n${entries.join(",\n")}\n  }`;
      let member = `  ${jsonString(spec.key)}: ${map}`;
      if (history.comments.beforeMap) {
        outsideMarkers.push(next);
        member = `  /* ${marker(next++)} */\n${member}`;
      }
      if (history.comments.afterMap) {
        outsideMarkers.push(next);
        member = `${member} /* ${marker(next++)} */`;
      }
      members.splice(Math.min(history.mapAt, members.length), 0, member);
    } else {
      for (const _ of servers) serverMarkers.push([]);
    }
    const tail: Array<string> = [];
    if (history.comments.end) {
      outsideMarkers.push(next);
      tail.push(`  // ${marker(next++)}`);
    }
    body = [...head, members.join(",\n"), ...tail, "}", ""]
      .filter((l, i, all) => l !== "" || i === all.length - 1)
      .join("\n");
  }
  const startServers = history.mapPresent
    ? servers.map(({ server, fields }, i) => ({
        name: server.name,
        entry: table(fields.map(([k, v]) => [k, valueData(v)])),
        markers: serverMarkers[i] ?? [],
      }))
    : [];
  const data = table([
    ...rest.map(([k, v]) => [k, valueData(v)] as const),
    ...(history.mapPresent
      ? [[spec.key, table(startServers.map((s) => [s.name, s.entry]))] as const]
      : []),
  ]);
  // jsonc-parser reads every JSONC text it is given, so only TOML has an
  // unreadable form: an unterminated string at the end of the file.
  const unreadable = toml && history.body === "unreadable";
  return {
    agent: history.agent,
    start: history.filePresent
      ? {
          text: unreadable ? `${body}broken = "unterminated\n` : body,
          data,
          readable: !unreadable,
        }
      : null,
    directoryOnly: !history.filePresent && history.directoryPresent,
    repeated: history.filePresent ? repeated : undefined,
    servers: history.filePresent && !unreadable ? startServers : [],
    mapPresent: history.filePresent && history.mapPresent,
    outsideMarkers: history.filePresent ? outsideMarkers : [],
    restKeys: history.filePresent ? rest.map(([k]) => k) : [],
    steps,
  };
}

// ---------------------------------------------------------------------------
// Model: which servers each step leaves installed, where each entry comes
// from, and which comments must still be in the file. Every call is owed
// success, so the model applies each step as written.

type EntrySource = { readonly start: Data } | { readonly upsert: number };
interface ExpectedStep {
  readonly installed: ReadonlyArray<readonly [string, EntrySource]>;
  readonly outsideMarkers: ReadonlyArray<number>;
  readonly insideMarkers: ReadonlyArray<number>;
  /** The agent's project directory exists, so auto-detection reports the agent. */
  readonly directory: boolean;
}
interface Expected {
  readonly steps: ReadonlyArray<ExpectedStep>;
}

function model(plan: Plan): Expected {
  const installed = new Map<
    string,
    { source: EntrySource; markers: ReadonlyArray<number> }
  >(
    plan.servers.map((s) => [
      s.name,
      { source: { start: s.entry }, markers: s.markers },
    ]),
  );
  let repeated = plan.repeated;
  // An upsert creates the config file and its parent directories (reference
  // docs line 22); no call deletes a directory.
  let directory = plan.start !== null || plan.directoryOnly;
  return {
    steps: plan.steps.map((step, i) => {
      // A name that is an Object.prototype property is refused (decision below).
      const refused = step.kind === "upsert" && isPrototypeName(step.name);
      if (step.kind === "remove") installed.delete(step.name);
      else if (!refused) {
        installed.set(step.name, { source: { upsert: i }, markers: [] });
        directory = true;
      }
      // A call on a name the map repeats rewrites the whole map (decision
      // 2026-12-02, #147): no copy repeats after it, and no comment inside
      // another entry is owed from then on.
      if (!refused && step.name === repeated) {
        repeated = undefined;
        for (const [name, v] of installed)
          installed.set(name, { ...v, markers: [] });
      }
      return {
        installed: [...installed]
          .map(([name, v]) => [name, v.source] as const)
          .sort(byKey),
        outsideMarkers: plan.outsideMarkers,
        insideMarkers: [...installed.values()]
          .flatMap((v) => v.markers)
          .sort((a, b) => a - b),
        directory,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Reach, from the plan alone.

const STATES = {
  upsertNew: "upsert of a new name",
  upsertExisting: "upsert of an existing name",
  removePresent: "remove of a present name",
  removeAbsent: "remove of an absent name",
  mapAbsent: "file without a server map",
  fileAbsent: "no config file",
  directoryOnly: "project directory without a config file",
  repeatedMap: "server map that repeats a name",
  repeatedTarget: "call on a name the server map repeats",
  mapEmptied: "remove of the last server",
  prototypeName: "server name that shadows Object.prototype",
  prototypeKey: "config key that shadows Object.prototype",
  outsideComment: "comment outside the server map",
  siblingComment: "comment inside another server's entry",
  compactSibling: "compact entry beside the target",
  commentsOnly: "starting file with no data",
  unreadable: "starting file add-mcp cannot read",
  controlCharacter: "string with a control character",
  serverLikeRoot: "file whose top-level tables look like servers",
  cursor: "agent cursor",
  codex: "agent codex",
  grok: "agent grok-build",
} as const;
const ALL_STATES: ReadonlyArray<string> = Object.values(STATES);

const CONTROL = /[\u0000-\u0008\u000b\u000e-\u001f\u007f]/;
function hasControlCharacter(data: Data): boolean {
  if (typeof data === "string") return CONTROL.test(data);
  if (Array.isArray(data)) return data.some(hasControlCharacter);
  return (
    isTable(data) &&
    data.table.some(([k, v]) => CONTROL.test(k) || hasControlCharacter(v))
  );
}

function reached(plan: Plan): Array<string> {
  const states = new Set<string>();
  states.add(
    plan.agent === "cursor"
      ? STATES.cursor
      : plan.agent === "codex"
        ? STATES.codex
        : STATES.grok,
  );
  if (plan.start === null) states.add(STATES.fileAbsent);
  else if (!plan.mapPresent) states.add(STATES.mapAbsent);
  if (plan.directoryOnly) states.add(STATES.directoryOnly);
  if (plan.repeated !== undefined) states.add(STATES.repeatedMap);
  if (plan.start !== null && !plan.start.readable)
    states.add(STATES.unreadable);
  if (
    plan.start !== null &&
    isTable(plan.start.data) &&
    plan.start.data.table.length === 0 &&
    plan.start.readable
  )
    states.add(STATES.commentsOnly);
  if (plan.start !== null && hasControlCharacter(plan.start.data))
    states.add(STATES.controlCharacter);
  if (
    plan.start !== null &&
    !plan.mapPresent &&
    isTable(plan.start.data) &&
    plan.start.data.table.length > 0 &&
    plan.start.data.table.every(
      ([, v]) =>
        isTable(v) &&
        v.table.some(
          ([k, x]) =>
            (SERVER_LIKE_KEYS as ReadonlyArray<string>).includes(k) &&
            typeof x === "string",
        ),
    )
  )
    states.add(STATES.serverLikeRoot);
  if (plan.outsideMarkers.length > 0) states.add(STATES.outsideComment);
  if (plan.restKeys.some(isPrototypeName)) states.add(STATES.prototypeKey);
  const names = new Set(plan.servers.map((s) => s.name));
  const commented = new Set(
    plan.servers.filter((s) => s.markers.length > 0).map((s) => s.name),
  );
  for (const s of plan.servers)
    if (isPrototypeName(s.name)) states.add(STATES.prototypeName);
  let repeated = plan.repeated;
  for (const step of plan.steps) {
    if (isPrototypeName(step.name)) states.add(STATES.prototypeName);
    if (
      step.name === repeated &&
      !(step.kind === "upsert" && isPrototypeName(step.name))
    ) {
      states.add(STATES.repeatedTarget);
      repeated = undefined;
    }
    if ([...commented].some((n) => n !== step.name))
      states.add(STATES.siblingComment);
    if (step.kind === "upsert") {
      states.add(
        names.has(step.name) ? STATES.upsertExisting : STATES.upsertNew,
      );
      names.add(step.name);
    } else {
      states.add(
        names.has(step.name) ? STATES.removePresent : STATES.removeAbsent,
      );
      if (names.delete(step.name) && names.size === 0)
        states.add(STATES.mapEmptied);
    }
    commented.delete(step.name);
  }
  if (
    plan.agent === "cursor" &&
    plan.start !== null &&
    plan.start.text.includes(": { ")
  )
    states.add(STATES.compactSibling);
  return [...states];
}

// ---------------------------------------------------------------------------
// Driver: one temp project per history, the public API only.

type FileObservation =
  | { readonly absent: true }
  | { readonly unreadable: string }
  | { readonly data: Data };
type TextObservation =
  | { readonly absent: true }
  | { readonly unreadable: string }
  | {
      readonly markers: ReadonlyArray<number>;
      readonly outside: null | {
        readonly before: string;
        readonly after: string;
      };
    };

const message = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n")[0] ?? "";

function readFile(agent: Agent, path: string): FileObservation {
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch {
    return { absent: true };
  }
  try {
    if (AGENTS[agent].format === "toml")
      return { data: encodeParsed(parseToml(content)) };
    // An empty or comment-only JSONC file is an empty config: add-mcp's own
    // tests install into one (tests/installer.test.ts:1691).
    const json = jsonc.stripComments(content);
    return {
      data: json.trim() === "" ? table([]) : encodeParsed(JSON.parse(json)),
    };
  } catch (error) {
    return { unreadable: message(error) };
  }
}

function readText(path: string): TextObservation {
  let content: string;
  try {
    content = readFileSync(path, "utf-8");
  } catch {
    return { absent: true };
  }
  const errors: Array<jsonc.ParseError> = [];
  const tree = jsonc.parseTree(content, errors);
  const empty = jsonc.stripComments(content).trim() === "";
  if (!empty && (!tree || errors.length > 0))
    return { unreadable: `${errors.length} jsonc errors` };
  const markers: Array<number> = [];
  const scanner = jsonc.createScanner(content, false);
  for (
    let kind = scanner.scan();
    kind !== jsonc.SyntaxKind.EOF;
    kind = scanner.scan()
  ) {
    if (
      kind === jsonc.SyntaxKind.LineCommentTrivia ||
      kind === jsonc.SyntaxKind.BlockCommentTrivia
    ) {
      const found = /oracle-comment-(\d+)/.exec(scanner.getTokenValue());
      if (found) markers.push(Number(found[1]));
    }
  }
  const map = tree && jsonc.findNodeAtLocation(tree, [AGENTS.cursor.key]);
  return {
    markers: markers.sort((a, b) => a - b),
    outside: map
      ? {
          before: content.slice(0, map.offset),
          after: content.slice(map.offset + map.length),
        }
      : null,
  };
}

function callResult(
  run: () => {
    success: unknown;
    path: unknown;
    removed?: unknown;
    error?: unknown;
  },
) {
  try {
    const r = run();
    return {
      result: {
        success: r.success,
        ...(r.removed === undefined ? {} : { removed: r.removed }),
        ...(r.error === undefined
          ? {}
          : { error: String(r.error).split("\n")[0] }),
      },
      shape: typeof r.success === "boolean" && typeof r.path === "string",
    };
  } catch (error) {
    return { threw: message(error) };
  }
}

function listedServers(listed: { servers: unknown; error?: unknown }) {
  const servers: ReadonlyArray<{ serverName: string; config: unknown }> =
    Array.isArray(listed.servers) ? listed.servers : [];
  return {
    serversIsArray: Array.isArray(listed.servers),
    names: servers.map((s) => s.serverName).sort(),
    configs: servers
      .map((s) => [s.serverName, encodeParsed(s.config)] as const)
      .sort(byKey),
    ...(listed.error === undefined
      ? {}
      : { error: String(listed.error).split("\n")[0] }),
  };
}

async function driver(
  plan: Plan,
  observe: (checkpoint: string, value: unknown) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "add-mcp-oracle-"));
  try {
    const spec = AGENTS[plan.agent];
    const cwd = join(root, "project");
    mkdirSync(cwd);
    const path = join(cwd, spec.file);
    if (plan.start !== null) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, plan.start.text);
      // The starting text must say what the plan's data says.
      const written = readFile(plan.agent, path);
      const premise = plan.start.readable
        ? "data" in written && isDeepStrictEqual(written.data, plan.start.data)
        : "unreadable" in written;
      if (!premise)
        throw new Error(
          `oracle setup: the starting file does not parse as the plan says:\n${plan.start.text}`,
        );
    } else if (plan.directoryOnly) {
      mkdirSync(dirname(path));
    }
    if (spec.format === "json") observe("start text", readText(path));
    for (const [step, call] of plan.steps.entries()) {
      if (call.kind === "upsert") {
        const refCwd = join(root, `reference-${step}`);
        mkdirSync(refCwd);
        const ref = callResult(() =>
          upsertServer(plan.agent, call.name, call.config, {
            local: true,
            cwd: refCwd,
          }),
        );
        const refFile = readFile(plan.agent, join(refCwd, spec.file));
        const servers =
          "data" in refFile ? lookup(refFile.data, spec.key) : undefined;
        const entry = lookup(servers, call.name);
        observe(
          "reference",
          "threw" in ref
            ? { step, threw: ref.threw }
            : entry === undefined
              ? {
                  step,
                  missing:
                    "data" in refFile ? "no entry under the name" : refFile,
                }
              : { step, entry },
        );
        observe("call", {
          step,
          ...callResult(() =>
            upsertServer(plan.agent, call.name, call.config, {
              local: true,
              cwd,
            }),
          ),
        });
      } else {
        observe("call", {
          step,
          ...callResult(() =>
            removeServer(plan.agent, call.name, { local: true, cwd }),
          ),
        });
      }
      observe("file", { step, file: readFile(plan.agent, path) });
      if (spec.format === "json")
        observe("text", { step, text: readText(path) });
      // Both documented forms: the agents named explicitly, and auto-detection.
      const forms: ReadonlyArray<
        readonly [string, { agents?: Array<Agent>; cwd: string }]
      > = [
        ["list", { agents: [plan.agent], cwd }],
        ["list detected", { cwd }],
      ];
      for (const [checkpoint, options] of forms) {
        try {
          const all = await listInstalledServers(options);
          const listed = all.find((a) => a.agentType === plan.agent);
          observe(
            checkpoint,
            listed === undefined
              ? { step, present: false }
              : { step, present: true, ...listedServers(listed) },
          );
        } catch (error) {
          observe(checkpoint, { step, threw: message(error) });
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Check.

interface StepRecord {
  reference?: { entry?: Data; missing?: unknown; threw?: string };
  call?: {
    result?: { success: unknown; removed?: unknown; error?: string };
    shape?: boolean;
    threw?: string;
  };
  file?: FileObservation;
  text?: TextObservation;
  list?: ListObservation;
  detected?: ListObservation;
}
interface ListObservation {
  present?: boolean;
  serversIsArray?: boolean;
  names?: ReadonlyArray<string>;
  configs?: ReadonlyArray<readonly [string, Data]>;
  error?: string;
  threw?: string;
}

function records(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
): { start?: TextObservation; steps: Array<StepRecord> } {
  const steps: Array<StepRecord> = plan.steps.map(() => ({}));
  let start: TextObservation | undefined;
  for (const { checkpoint, value } of trace) {
    if (checkpoint === "start text") {
      start = value as TextObservation;
      continue;
    }
    const v = value as { step: number } & Record<string, unknown>;
    const record = steps[v.step];
    if (!record) continue;
    if (checkpoint === "reference")
      record.reference = v as StepRecord["reference"];
    if (checkpoint === "call") record.call = v as StepRecord["call"];
    if (checkpoint === "file") record.file = v.file as FileObservation;
    if (checkpoint === "text") record.text = v.text as TextObservation;
    if (checkpoint === "list") record.list = v as ListObservation;
    if (checkpoint === "list detected") record.detected = v as ListObservation;
  }
  return { start, steps };
}

// The file before step i: the plan's own data for the first call, then what
// the previous call left. Undefined when that file cannot be read: a plan
// that starts unreadable, or an earlier step's violation.
function before(
  plan: Plan,
  steps: ReadonlyArray<StepRecord>,
  i: number,
): Data | undefined {
  const first: FileObservation =
    plan.start === null
      ? { absent: true }
      : plan.start.readable
        ? { data: plan.start.data }
        : { unreadable: "plan" };
  const file: FileObservation | undefined =
    i === 0 ? first : steps[i - 1]?.file;
  if (file === undefined) return undefined;
  if ("absent" in file) return table([]);
  return "data" in file ? file.data : undefined;
}

function startFile(plan: Plan): FileObservation {
  if (plan.start === null) return { absent: true };
  return plan.start.readable
    ? { data: plan.start.data }
    : { unreadable: "plan" };
}

function withEntry(
  doc: Data,
  key: string,
  name: string,
  entry: Data | undefined,
): Data {
  const fields = isTable(doc) ? doc.table : [];
  const servers = fields.find(([k]) => k === key)?.[1];
  if (entry === undefined && !isTable(servers)) return doc;
  const kept = isTable(servers)
    ? servers.table.filter(([k]) => k !== name)
    : [];
  const map = table(entry === undefined ? kept : [...kept, [name, entry]]);
  return table([...fields.filter(([k]) => k !== key), [key, map]]);
}

const LAW = {
  upsert: "L1 upsert keeps the rest",
  remove: "L2 remove keeps the rest",
  list: "L3 list follows the file",
  comments: "L4 Cursor keeps comments",
  noThrow: "L5 no throw",
} as const;

function checkUpsert(plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const { steps } = records(plan, trace);
  const key = AGENTS[plan.agent].key;
  for (const [i, step] of plan.steps.entries()) {
    if (step.kind !== "upsert") continue;
    const was = before(plan, steps, i);
    if (was === undefined) continue;
    const record = steps[i] ?? {};
    const call = record.call;
    if (isPrototypeName(step.name)) {
      const refused = differs(
        `upsert ${i}`,
        LAW.upsert,
        {
          success: call?.result?.success,
          names: call?.result?.error?.includes(step.name),
        },
        { success: false, names: true },
        "upsertServer did not refuse a name that is an Object.prototype property",
      );
      if (refused) return refused;
      const prior = i === 0 ? startFile(plan) : steps[i - 1]?.file;
      const untouched = differs(
        `file after upsert ${i}`,
        LAW.upsert,
        record.file,
        prior,
        "a refused upsert changed the file",
      );
      if (untouched) return untouched;
      continue;
    }
    const failed = differs(
      `upsert ${i}`,
      LAW.upsert,
      call?.result,
      { success: true },
      "upsertServer did not return { success: true }",
    );
    if (failed) return failed;
    const entry = record.reference?.entry;
    if (entry === undefined)
      return violation(
        `reference ${i}`,
        "the same upsert into an empty project wrote no entry under the name",
        LAW.upsert,
        { actual: record.reference, expected: { entry: "an entry" } },
      );
    const anchor = Object.fromEntries(
      Object.keys(step.anchor).map((k) => [k, lookup(entry, k)]),
    );
    const wrongAnchor = differs(
      `reference ${i}`,
      LAW.upsert,
      anchor,
      step.anchor,
      "the written entry does not carry the caller's url, or command and args",
    );
    if (wrongAnchor) return wrongAnchor;
    const changed = differs(
      `file after upsert ${i}`,
      LAW.upsert,
      record.file,
      { data: withEntry(was, key, step.name, entry) },
      "the file changed outside the target entry, or the entry is not the reference entry",
    );
    if (changed) return changed;
  }
  return pass;
}

function checkRemove(plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const { steps } = records(plan, trace);
  const key = AGENTS[plan.agent].key;
  for (const [i, step] of plan.steps.entries()) {
    if (step.kind !== "remove") continue;
    const record = steps[i] ?? {};
    const was = before(plan, steps, i);
    if (was === undefined) continue;
    const held = lookup(lookup(was, key), step.name) !== undefined;
    const result = differs(
      `remove ${i}`,
      LAW.remove,
      record.call?.result,
      { success: true, removed: held },
      "removeServer did not return { success: true, removed } with removed true exactly when the entry existed",
    );
    if (result) return result;
    const wasAbsent =
      i === 0
        ? plan.start === null
        : steps[i - 1]?.file !== undefined &&
          "absent" in (steps[i - 1]?.file ?? {});
    const owed: FileObservation = wasAbsent
      ? { absent: true }
      : { data: withEntry(was, key, step.name, undefined) };
    const changed = differs(
      `file after remove ${i}`,
      LAW.remove,
      record.file,
      owed,
      "the file changed outside the target entry",
    );
    if (changed) return changed;
  }
  return pass;
}

// What the check compares of one list result. The error text is not
// promised, only that it is set (reference docs line 70).
const listed = (o: ListObservation | undefined) =>
  o === undefined
    ? undefined
    : o.threw !== undefined
      ? { threw: o.threw }
      : o.present === false
        ? { present: false }
        : {
            present: true,
            serversIsArray: o.serversIsArray,
            names: o.names,
            configs: o.configs,
            errored: typeof o.error === "string" && o.error.length > 0,
          };

function checkList(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const { steps } = records(plan, trace);
  for (const [i, owed] of expected.steps.entries()) {
    const record = steps[i] ?? {};
    let want: unknown;
    if (plan.start !== null && !plan.start.readable) {
      // A config that cannot be read is listed with no servers and its error.
      // Whether a call may replace an unreadable file is not decided, so the
      // law speaks only while the file stays unreadable.
      if (!(record.file && "unreadable" in record.file)) break;
      want = {
        present: true,
        serversIsArray: true,
        names: [],
        configs: [],
        errored: true,
      };
    } else {
      const configs = owed.installed.map(([name, source]) => {
        const entry: Data | { referenceMissing: unknown } =
          "start" in source
            ? source.start
            : (steps[source.upsert]?.reference?.entry ?? {
                referenceMissing: steps[source.upsert]?.reference,
              });
        return [name, entry] as const;
      });
      want = {
        present: true,
        serversIsArray: true,
        names: owed.installed.map(([name]) => name).sort(),
        configs,
        errored: false,
      };
    }
    const named = differs(
      `list after step ${i}`,
      LAW.list,
      listed(record.list),
      want,
      "listInstalledServers({ agents: [agent] }) does not list exactly the installed servers with their stored entries",
    );
    if (named) return named;
    const detected = differs(
      `detected list after step ${i}`,
      LAW.list,
      listed(record.detected),
      owed.directory ? want : { present: false },
      "listInstalledServers({ cwd }) does not list the detected agent with exactly its installed servers",
    );
    if (detected) return detected;
  }
  return pass;
}

function markersOf(
  text: TextObservation | undefined,
): ReadonlyArray<number> | undefined {
  return text && "markers" in text ? text.markers : undefined;
}

function checkOutsideComments(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const { start, steps } = records(plan, trace);
  for (const [i, owed] of expected.steps.entries()) {
    const record = steps[i] ?? {};
    const present = markersOf(record.text);
    if (
      present === undefined &&
      plan.start === null &&
      record.file &&
      "absent" in record.file
    )
      continue;
    const kept = present?.filter((m) => owed.outsideMarkers.includes(m));
    const lost = differs(
      `comments after step ${i}`,
      LAW.comments,
      kept,
      owed.outsideMarkers,
      "a comment outside mcpServers is gone",
    );
    if (lost) return lost;
    const prior = i === 0 ? start : steps[i - 1]?.text;
    const priorOutside = prior && "outside" in prior ? prior.outside : null;
    if (priorOutside === null) continue;
    const now =
      record.text && "outside" in record.text
        ? record.text.outside
        : record.text;
    const moved = differs(
      `text after step ${i}`,
      LAW.comments,
      now,
      priorOutside,
      "the text before or after the mcpServers value changed",
    );
    if (moved) return moved;
  }
  return pass;
}

function checkSiblingComments(
  plan: Plan,
  trace: ReadonlyArray<Observation>,
  expected: Expected,
): Verdict {
  const { steps } = records(plan, trace);
  for (const [i, owed] of expected.steps.entries()) {
    const present = markersOf(steps[i]?.text) ?? [];
    const missing = owed.insideMarkers.filter((m) => !present.includes(m));
    const lost = differs(
      `comments after step ${i}`,
      LAW.comments,
      missing,
      [],
      "a comment inside another server's entry is gone",
    );
    if (lost) return lost;
  }
  return pass;
}

function checkNoThrow(plan: Plan, trace: ReadonlyArray<Observation>): Verdict {
  const { steps } = records(plan, trace);
  for (const [i, record] of steps.entries()) {
    const call = record.call;
    const returned = differs(
      `call ${i}`,
      LAW.noThrow,
      call && { threw: call.threw, shape: call.shape },
      { threw: undefined, shape: true },
      `${plan.steps[i]?.kind ?? "call"} threw or returned something other than { success, path }`,
    );
    if (returned) return returned;
    const resolved = differs(
      `list after step ${i}`,
      LAW.noThrow,
      [record.list?.threw, record.detected?.threw],
      [undefined, undefined],
      "listInstalledServers rejected",
    );
    if (resolved) return resolved;
  }
  return pass;
}

// ---------------------------------------------------------------------------
// Constructed histories. Each overrides only fields that the grammar
// generates, with values the grammar can produce.

const stepFrom = (base: History, step: Partial<Step>): Step => ({
  ...(base.steps[0] ?? {
    upsert: true,
    name: "neon",
    remote: true,
    transport: "http",
    target: "u",
    args: [],
    pairs: [],
  }),
  ...step,
});
const firstStep = (base: History, step: Partial<Step>): ReadonlyArray<Step> => [
  stepFrom(base, step),
  ...base.steps.slice(1),
];
const keepServer = (
  base: History,
  overrides: Partial<StoredServer> = {},
): StoredServer => ({
  ...(base.servers[0] ?? {
    name: "keep",
    remote: true,
    target: "k",
    args: [],
    headers: [],
    extra: [],
    compact: false,
    comment: false,
  }),
  ...overrides,
});
const freshName = (servers: ReadonlyArray<StoredServer>) =>
  ORDINARY_NAMES.find((n) => !servers.some((s) => s.name === n)) ?? "neon";

// A Cursor map that repeats "neon", beside "keep" with a comment inside and
// "github", and a comment in every outside slot: first the call on "github",
// which edits the present entry in place, then the same kind of call on
// "neon", which rewrites the map.
const repeatedName = (base: History, upsert: boolean): History => ({
  ...base,
  agent: "cursor",
  filePresent: true,
  body: "data",
  mapPresent: true,
  servers: [
    keepServer(base, { name: "neon" }),
    keepServer(base, { name: "keep", comment: true }),
    keepServer(base, { name: "github", comment: false }),
  ],
  repeatFirst: true,
  comments: { top: true, beforeMap: true, afterMap: true, end: true },
  steps: [
    stepFrom(base, { upsert, name: "github" }),
    stepFrom(base, { upsert, name: "neon" }),
  ],
});
const REPEATED_CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "a repeated name, then an upsert of it",
    enters: [STATES.repeatedMap, STATES.repeatedTarget, STATES.siblingComment],
    build: (base): History => repeatedName(base, true),
  },
  {
    name: "a repeated name, then a remove of it",
    enters: [STATES.repeatedMap, STATES.repeatedTarget, STATES.siblingComment],
    build: (base): History => repeatedName(base, false),
  },
];

const ORDINARY_CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "add a new name",
    enters: [STATES.upsertNew],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      mapPresent: true,
      steps: firstStep(base, { upsert: true, name: freshName(base.servers) }),
    }),
  },
  {
    name: "replace an existing name",
    enters: [STATES.upsertExisting],
    build: (base): History => {
      const server = keepServer(base);
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server, ...base.servers.slice(1)],
        steps: firstStep(base, { upsert: true, name: server.name }),
      };
    },
  },
  {
    name: "remove a present name",
    enters: [STATES.removePresent],
    build: (base): History => {
      const server = keepServer(base);
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server, ...base.servers.slice(1)],
        steps: firstStep(base, { upsert: false, name: server.name }),
      };
    },
  },
  {
    name: "remove an absent name",
    enters: [STATES.removeAbsent],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      steps: firstStep(base, { upsert: false, name: freshName(base.servers) }),
    }),
  },
  {
    name: "upsert into a file without a server map",
    enters: [STATES.mapAbsent],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      mapPresent: false,
      steps: firstStep(base, { upsert: true }),
    }),
  },
  {
    name: "upsert with no config file",
    enters: [STATES.fileAbsent],
    build: (base): History => ({
      ...base,
      filePresent: false,
      directoryPresent: false,
      steps: firstStep(base, { upsert: true }),
    }),
  },
  // A remove of an absent name leaves the file missing, so the list after it
  // sees the project directory alone.
  ...ALL_AGENTS.map(
    (agent): ConstructedHistory<History> => ({
      name: `a ${agent} project directory without its config file`,
      enters: [STATES.directoryOnly],
      build: (base): History => ({
        ...base,
        agent,
        filePresent: false,
        directoryPresent: true,
        steps: firstStep(base, {
          upsert: false,
          name: freshName(base.servers),
        }),
      }),
    }),
  ),
  ...REPEATED_CONSTRUCTED,
  {
    name: "remove the last server",
    enters: [STATES.mapEmptied],
    build: (base): History => {
      const server = keepServer(base);
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server],
        steps: firstStep(base, { upsert: false, name: server.name }),
      };
    },
  },
  {
    name: "upsert into a file with no data",
    enters: [STATES.commentsOnly],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "comments only",
      comments: { ...base.comments, top: true, end: true },
      steps: firstStep(base, { upsert: true }),
    }),
  },
  {
    name: "an unreadable TOML file",
    enters: [STATES.unreadable],
    build: (base): History => ({
      ...base,
      agent: "codex",
      filePresent: true,
      body: "unreadable",
      steps: firstStep(base, { upsert: true }),
    }),
  },
];

const EDGE_CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "a TOML string with a repeated escape character",
    enters: [STATES.controlCharacter],
    build: (base): History => ({
      ...base,
      agent: "codex",
      filePresent: true,
      body: "data",
      rest: [["theme", "\u001bx\u001b"]],
      steps: firstStep(base, { upsert: true, name: "neon" }),
    }),
  },
  {
    name: "top-level tables that look like servers",
    enters: [STATES.serverLikeRoot],
    build: (base): History => ({
      ...base,
      agent: "cursor",
      filePresent: true,
      body: "data",
      mapPresent: false,
      rest: [["theme", { fields: [["type", "dark"]] }]],
      steps: firstStep(base, { upsert: true, name: "neon" }),
    }),
  },
  {
    name: "upsert a server named __proto__",
    enters: [STATES.prototypeName],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      mapPresent: true,
      steps: firstStep(base, { upsert: true, name: "__proto__" }),
    }),
  },
  {
    name: "upsert a server named constructor",
    enters: [STATES.prototypeName],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      mapPresent: true,
      steps: firstStep(base, { upsert: true, name: "constructor" }),
    }),
  },
  {
    name: "a starting server named toString",
    enters: [STATES.prototypeName],
    build: (base): History => {
      const server = keepServer(base, { name: "toString" });
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server],
        steps: firstStep(base, { upsert: true, name: "neon" }),
      };
    },
  },
  {
    name: "remove a starting server named toString",
    enters: [STATES.prototypeName],
    build: (base): History => {
      const server = keepServer(base, { name: "toString" });
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server],
        steps: firstStep(base, { upsert: false, name: "toString" }),
      };
    },
  },
  {
    name: "a __proto__ key inside another server's entry",
    enters: [STATES.prototypeKey],
    build: (base): History => {
      const server = keepServer(base, {
        name: "keep",
        extra: [["__proto__", "x"]],
      });
      return {
        ...base,
        agent: "codex",
        filePresent: true,
        body: "data",
        mapPresent: true,
        rest: [["constructor", "c"]],
        servers: [server],
        steps: firstStep(base, { upsert: true, name: "neon" }),
      };
    },
  },
];

const CURSOR_CONSTRUCTED: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "comments in every outside slot",
    enters: [STATES.outsideComment],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "data",
      mapPresent: true,
      comments: { top: true, beforeMap: true, afterMap: true, end: true },
      steps: firstStep(base, { upsert: true, name: freshName(base.servers) }),
    }),
  },
  {
    name: "a commented sibling, then a new name",
    enters: [STATES.siblingComment],
    build: (base): History => {
      const server = keepServer(base, {
        name: "keep",
        comment: true,
        compact: false,
      });
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [server],
        steps: firstStep(base, { upsert: true, name: "neon" }),
      };
    },
  },
  {
    name: "a compact commented sibling, then a remove",
    enters: [STATES.compactSibling, STATES.siblingComment],
    build: (base): History => {
      const keep = keepServer(base, {
        name: "keep",
        comment: true,
        compact: true,
      });
      const other: StoredServer = { ...keep, name: "github", comment: false };
      return {
        ...base,
        filePresent: true,
        body: "data",
        mapPresent: true,
        servers: [keep, other],
        steps: firstStep(base, { upsert: false, name: "github" }),
      };
    },
  },
  {
    name: "a file with only comments",
    enters: [STATES.commentsOnly, STATES.outsideComment],
    build: (base): History => ({
      ...base,
      filePresent: true,
      body: "comments only",
      comments: { ...base.comments, top: true, end: true },
      steps: firstStep(base, { upsert: true }),
    }),
  },
  ...REPEATED_CONSTRUCTED,
];

// ---------------------------------------------------------------------------
// Calibrations: a wrong answer each check must reject.

const firstOf = (trace: ReadonlyArray<Observation>, checkpoint: string) =>
  trace.findIndex((o) => o.checkpoint === checkpoint);
const replaceAt = (
  trace: ReadonlyArray<Observation>,
  index: number,
  value: unknown,
) =>
  index < 0
    ? undefined
    : trace.map((o, i) =>
        i === index ? { checkpoint: o.checkpoint, value } : o,
      );

const calibrations = {
  upsert: (history: string): Calibration<History, Plan> => ({
    name: "a stray key appears beside the new entry",
    law: LAW.upsert,
    history: { constructed: history },
    corrupt: (trace) => {
      const index = firstOf(trace, "file");
      const value = trace[index]?.value as
        | { step: number; file: FileObservation }
        | undefined;
      if (!value || !("data" in value.file) || !isTable(value.file.data))
        return undefined;
      return replaceAt(trace, index, {
        step: value.step,
        file: {
          data: table([...value.file.data.table, ["oracle stray key", 1]]),
        },
      });
    },
  }),
  remove: (history: string): Calibration<History, Plan> => ({
    name: "removed reports false for a present entry",
    law: LAW.remove,
    history: { constructed: history },
    corrupt: (trace) => {
      const index = firstOf(trace, "call");
      const value = trace[index]?.value as
        | { step: number; result: Record<string, unknown>; shape: boolean }
        | undefined;
      if (!value?.result) return undefined;
      return replaceAt(trace, index, {
        ...value,
        result: { ...value.result, removed: false },
      });
    },
  }),
  list: (history: string): Calibration<History, Plan> => ({
    name: "the list drops the new server",
    law: LAW.list,
    history: { constructed: history },
    corrupt: (trace) => {
      const index = firstOf(trace, "list");
      const value = trace[index]?.value as
        | { step: number; names: Array<string>; configs: Array<unknown> }
        | undefined;
      if (!value?.names?.length) return undefined;
      return replaceAt(trace, index, {
        ...value,
        names: value.names.slice(1),
        configs: value.configs.slice(1),
      });
    },
  }),
};

// ---------------------------------------------------------------------------
// Properties.

const ordinary = grammar({ agents: ALL_AGENTS, edge: false });
const edgeInputs = grammar({ agents: ALL_AGENTS, edge: true });
const cursorOnly = grammar({ agents: ["cursor"], edge: false });

const ORDINARY_STATES = ORDINARY_CONSTRUCTED.flatMap((c) => c.enters);
const EDGE_STATES = EDGE_CONSTRUCTED.flatMap((c) => c.enters);
const CURSOR_STATES = CURSOR_CONSTRUCTED.flatMap((c) => c.enters);
const measuredBesides = (states: ReadonlyArray<string>) =>
  ALL_STATES.filter((s) => !states.includes(s));

// Each history does real file I/O, and the gap check reruns the file for
// every mutant, so the budget stays small and constructed histories carry reach.
const RUNS = { runs: 15, fixedSeeds: [20261202], bases: 1 } as const;
const TIMEOUT = 30_000;
const AUTHORITY = {
  upsert:
    'Decision by Andre Landgraf (GitHub andrelandgraf), 2026-12-02: a server name that is an Object.prototype property is refused with success: false and an error naming the server, and nothing is written. web/content/docs/03-sdk/01-reference.mdx:22 "Reinstalling an existing name replaces the entire entry rather than merging fields ... Unrelated servers and config sections are preserved"; CHANGELOG.md:88 (2.0.0) "unrelated servers and all other config sections are still preserved"; tests/e2e/install.test.ts:1065. Approved for this oracle by Andre Landgraf (GitHub andrelandgraf), 2026-12-02, "create an oracle" instruction.',
  remove:
    'web/content/docs/03-sdk/01-reference.mdx:46 "Removes a server entry ... Succeeds (with removed: false) when the config or entry doesn\'t exist"; tests/formats-remove.test.ts:65 "removes server key, preserves other keys"; tests/lib.test.ts:224. Approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-02, "create an oracle" instruction.',
  list: 'web/content/docs/03-sdk/01-reference.mdx:60 "Gathers installed servers"; :70 an agent whose config cannot be read is returned with error set; README.md:121 "Detects project-level config files (.cursor/, .vscode/, .mcp.json, etc.)"; web/content/docs/01-quickstart.mdx:16 "The CLI detects the agents configured in your project (.cursor/, .vscode/, .mcp.json, ...)". Approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-02, "create an oracle" instruction; detection by project directory approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-11.',
  comments:
    'src/formats/json.ts:159 "Preserves comments and formatting when possible"; tests/formats-remove.test.ts:114 "JSON: preserves comments in JSONC files"; tests/e2e/install.test.ts:1553. Decision by Andre Landgraf (GitHub andrelandgraf), 2026-12-02: the JSON writer replaces the whole server map when the map repeats the installed name, because jsonc.modify edits the first copy and agents read the last (#147); CHANGELOG.md:8 (Unreleased) "remove deletes every copy of a server name that a JSON config repeats ... Comments inside that server map are not kept." Approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-02, "create an oracle" instruction; the repeated-name limit approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-11.',
  noThrow:
    'README.md:554 "upsertServer and removeServer return { success, path, error? } rather than throwing"; web/content/docs/03-sdk/01-reference.mdx:40 "Never throws". Approved by Andre Landgraf (GitHub andrelandgraf), 2026-12-02, "create an oracle" instruction.',
} as const;
const ORDINARY_LIMITS =
  "This property draws printable strings and keys other than type, url, and command; names and keys that shadow Object.prototype, control characters, and server-like top-level tables are in the edge-inputs property of the same law.";
const SHAPE_LIMITS =
  "Every server-map entry is a table, because listInstalledServers skips null, string, number, and boolean entries while removeServer reports them removed: true and deletes them, and array entries, which both list and remove, are not generated either; the mcpServers key itself is never repeated, because the writers edit its first copy, or fail when that copy is an array, while listInstalledServers reads the last.";
const TOML_LIMITS = `TOML comments, number types (1.0 becomes 1), and value spelling are not checked; no document promises them for Codex or Grok Build. Starting files are well-formed TOML or JSONC; server urls and commands are never empty; dates and integers beyond 2^53 are not generated; JSON files hold no __proto__ key (jsonc-parser drops it). ${SHAPE_LIMITS} Project installs only.`;

oracleProperty({
  id: "L1 upsert keeps the rest",
  owns: ["src/lib.ts#upsertServer"],
  law: {
    statement:
      "For every readable Cursor, Codex, or Grok Build project config and every server name and config, upsertServer returns success: true, and the file then parses to its data before the call with only the target entry set to the entry the same call writes into an empty project, which carries the caller's url, or command and args.",
    authority: AUTHORITY.upsert,
    limits: `${ORDINARY_LIMITS} ${TOML_LIMITS}`,
  },
  histories: {
    arbitrary: ordinary,
    ...RUNS,
    states: ORDINARY_STATES,
    measured: measuredBesides(ORDINARY_STATES),
    constructed: ORDINARY_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  // The writers skip mkdir for an existing directory, skip parsing for a
  // missing file, and stop the bare-map scan at the first non-entry; losing
  // one of those shortcuts changes no observation, so the bound holds them.
  work: { ratio: 1 },
  check: (plan, trace) => checkUpsert(plan, trace),
  calibrations: [calibrations.upsert("add a new name")],
});

oracleProperty({
  id: "L1 upsert keeps the rest, edge inputs",
  owns: ["src/lib.ts#upsertServer"],
  law: {
    statement:
      "For every readable Cursor, Codex, or Grok Build project config, including keys that are Object.prototype properties, strings with control characters, and top-level tables that carry a type, url, or command string, upsertServer returns success: true, and the file then parses to its data before the call with only the target entry set to the entry the same call writes into an empty project; a server name that is an Object.prototype property (__proto__, constructor, toString, ...) returns success: false with an error naming it, and the file is unchanged.",
    authority: AUTHORITY.upsert,
    limits: TOML_LIMITS,
  },
  histories: {
    arbitrary: edgeInputs,
    ...RUNS,
    states: EDGE_STATES,
    measured: measuredBesides(EDGE_STATES),
    constructed: EDGE_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace) => checkUpsert(plan, trace),
  calibrations: [calibrations.upsert("upsert a server named __proto__")],
});

oracleProperty({
  id: "L2 remove keeps the rest",
  owns: ["src/lib.ts#removeServer"],
  law: {
    statement:
      "For every readable Cursor, Codex, or Grok Build project config and every server name, removeServer returns success: true and removed: true exactly when the server map held the name, and the file then parses to its data before the call without the target entry; a missing file stays missing.",
    authority: AUTHORITY.remove,
    limits: `${ORDINARY_LIMITS} ${TOML_LIMITS}`,
  },
  histories: {
    arbitrary: ordinary,
    ...RUNS,
    states: ORDINARY_STATES,
    measured: measuredBesides(ORDINARY_STATES),
    constructed: ORDINARY_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  // A remove of a missing file returns before reading anything; losing that
  // shortcut changes no observation, so the bound holds it.
  work: { ratio: 1.02 },
  check: (plan, trace) => checkRemove(plan, trace),
  calibrations: [calibrations.remove("remove a present name")],
});

oracleProperty({
  id: "L2 remove keeps the rest, edge inputs",
  owns: ["src/lib.ts#removeServer"],
  law: {
    statement:
      "For every readable project config, including names and keys that shadow Object.prototype, strings with control characters, and top-level tables that carry a type, url, or command string, removeServer returns success: true and removed: true exactly when the server map held the name, and the file then parses to its data before the call without the target entry.",
    authority: AUTHORITY.remove,
    limits: TOML_LIMITS,
  },
  histories: {
    arbitrary: edgeInputs,
    ...RUNS,
    states: EDGE_STATES,
    measured: measuredBesides(EDGE_STATES),
    constructed: EDGE_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace) => checkRemove(plan, trace),
  calibrations: [
    {
      name: "removed is not a boolean",
      law: LAW.remove,
      history: { constructed: "remove a starting server named toString" },
      corrupt: (trace) => {
        const index = trace.findIndex((o) => o.checkpoint === "call");
        const value = trace[index]?.value as
          | { step: number; result?: Record<string, unknown>; shape: boolean }
          | undefined;
        if (!value?.result) return undefined;
        return replaceAt(trace, index, {
          ...value,
          result: { success: true, removed: "not a boolean" },
        });
      },
    },
  ],
});

oracleProperty({
  id: "L3 list follows the file",
  owns: ["src/reader.ts#listInstalledServers"],
  law: {
    statement:
      "For every history of upserts and removes on a Cursor, Codex, or Grok Build project config, after each call listInstalledServers({ agents: [agent], cwd }) and listInstalledServers({ cwd }) report the agent, with no error, listing exactly the starting servers plus the names upserted and not removed since, each with its starting entry or the entry of its latest upsert; auto-detection reports the agent exactly while its project directory (.cursor/, .codex/, .grok/) exists, with no servers while that directory holds no config file; while the config file cannot be read, the agent is listed with no servers and its error set.",
    authority: AUTHORITY.list,
    limits: `The identity, configPath, scope, and detected fields are not checked. After a call replaces an unreadable file, nothing is checked. ${ORDINARY_LIMITS} ${TOML_LIMITS}`,
  },
  histories: {
    arbitrary: ordinary,
    ...RUNS,
    states: ORDINARY_STATES,
    measured: measuredBesides(ORDINARY_STATES),
    constructed: ORDINARY_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace, expected) => checkList(plan, trace, expected),
  calibrations: [
    calibrations.list("add a new name"),
    {
      name: "the list hides the read error",
      law: LAW.list,
      history: { constructed: "an unreadable TOML file" },
      corrupt: (trace) => {
        const index = firstOf(trace, "list");
        const value = trace[index]?.value as
          | (ListObservation & { step: number })
          | undefined;
        if (value?.error === undefined) return undefined;
        const { error: _hidden, ...rest } = value;
        return replaceAt(trace, index, rest);
      },
    },
    {
      name: "the list reports the earlier copy of a repeated name",
      law: LAW.list,
      history: { constructed: "a repeated name, then a remove of it" },
      corrupt: (trace) => {
        const index = firstOf(trace, "list");
        const value = trace[index]?.value as
          | (ListObservation & { step: number })
          | undefined;
        if (!value?.configs) return undefined;
        return replaceAt(trace, index, {
          ...value,
          configs: value.configs.map(([name, config]) =>
            name === "neon"
              ? ([name, table([["url", "earlier copy"]])] as const)
              : ([name, config] as const),
          ),
        });
      },
    },
    {
      name: "auto-detection leaves out a project directory without a config file",
      law: LAW.list,
      history: {
        constructed: "a cursor project directory without its config file",
      },
      corrupt: (trace) =>
        replaceAt(trace, firstOf(trace, "list detected"), {
          step: 0,
          present: false,
        }),
    },
  ],
});

oracleProperty({
  id: "L3 list follows the file, edge inputs",
  owns: ["src/reader.ts#listInstalledServers"],
  law: {
    statement:
      "For every history on a project config, including names and keys that shadow Object.prototype, strings with control characters, and top-level tables that carry a type, url, or command string, after each call listInstalledServers reports the agent with no error and lists exactly the servers installed so far, each with its stored entry.",
    authority: AUTHORITY.list,
    limits: `The identity, configPath, scope, and detected fields are not checked. ${TOML_LIMITS}`,
  },
  histories: {
    arbitrary: edgeInputs,
    ...RUNS,
    states: EDGE_STATES,
    measured: measuredBesides(EDGE_STATES),
    constructed: EDGE_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace, expected) => checkList(plan, trace, expected),
  calibrations: [calibrations.list("a starting server named toString")],
});

oracleProperty({
  id: "L4 Cursor keeps comments outside mcpServers",
  owns: [
    "src/formats/json.ts#writeJsonConfig",
    "src/formats/json.ts#removeJsonConfigKey",
  ],
  law: {
    statement:
      "For every .cursor/mcp.json that jsonc-parser reads without error, after each upsertServer or removeServer every comment outside mcpServers is still in the file, and when mcpServers already existed the text before and after its value is byte-identical.",
    authority: AUTHORITY.comments,
    limits: `Comments between two server entries and on an entry's own line are not generated; which entry owns them is undecided. The whitespace of other entries inside mcpServers is not compared. Comments inside other servers' entries are checked by the next property. ${SHAPE_LIMITS}`,
  },
  histories: {
    arbitrary: cursorOnly,
    ...RUNS,
    states: CURSOR_STATES,
    measured: measuredBesides(CURSOR_STATES),
    constructed: CURSOR_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  work: { ratio: 1 },
  check: (plan, trace, expected) => checkOutsideComments(plan, trace, expected),
  calibrations: [
    {
      name: "the top comment is gone",
      law: LAW.comments,
      history: { constructed: "comments in every outside slot" },
      corrupt: (trace) => {
        const index = trace.findIndex((o) => o.checkpoint === "text");
        const value = trace[index]?.value as
          | { step: number; text: TextObservation }
          | undefined;
        if (!value || !("markers" in value.text)) return undefined;
        return replaceAt(trace, index, {
          step: value.step,
          text: { ...value.text, markers: value.text.markers.slice(1) },
        });
      },
    },
    {
      name: "a byte after mcpServers changed",
      law: LAW.comments,
      history: { constructed: "comments in every outside slot" },
      corrupt: (trace) => {
        const index = trace.findIndex((o) => o.checkpoint === "text");
        const value = trace[index]?.value as
          | { step: number; text: TextObservation }
          | undefined;
        if (!value || !("outside" in value.text) || value.text.outside === null)
          return undefined;
        return replaceAt(trace, index, {
          step: value.step,
          text: {
            ...value.text,
            outside: {
              ...value.text.outside,
              after: `${value.text.outside.after} `,
            },
          },
        });
      },
    },
  ],
});

oracleProperty({
  id: "L4 Cursor keeps comments inside other servers",
  owns: [
    "src/formats/json.ts#writeJsonConfig",
    "src/formats/json.ts#removeJsonConfigKey",
  ],
  law: {
    statement:
      "For every .cursor/mcp.json that jsonc-parser reads without error, after each upsertServer or removeServer every comment inside another server's entry is still in the file.",
    authority: AUTHORITY.comments,
    limits: `Comments between two server entries and on an entry's own line are not generated. A comment inside the replaced or removed entry may go or stay. The whitespace of other entries is not compared. When the server map repeats the call's server name, upsertServer and removeServer rewrite the whole server map, so comments inside other servers' entries are not checked from that call on; the comments outside the map and the text around it are checked by the previous property, and the other servers' data by L1 and L2. ${SHAPE_LIMITS}`,
  },
  histories: {
    arbitrary: cursorOnly,
    ...RUNS,
    states: CURSOR_STATES,
    measured: measuredBesides(CURSOR_STATES),
    constructed: CURSOR_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace, expected) => checkSiblingComments(plan, trace, expected),
  calibrations: [
    {
      name: "the sibling's comment is gone",
      law: LAW.comments,
      history: { constructed: "a compact commented sibling, then a remove" },
      corrupt: (trace) => {
        const index = trace.findIndex((o) => o.checkpoint === "text");
        const value = trace[index]?.value as
          | { step: number; text: TextObservation }
          | undefined;
        if (!value || !("markers" in value.text)) return undefined;
        return replaceAt(trace, index, {
          step: value.step,
          text: { ...value.text, markers: [] },
        });
      },
    },
    {
      name: "a call on another name drops the sibling's comment in a map that repeats a name",
      law: LAW.comments,
      history: { constructed: "a repeated name, then an upsert of it" },
      corrupt: (trace) => {
        const index = trace.findIndex((o) => o.checkpoint === "text");
        const value = trace[index]?.value as
          | { step: number; text: TextObservation }
          | undefined;
        if (!value || !("markers" in value.text)) return undefined;
        return replaceAt(trace, index, {
          step: value.step,
          text: { ...value.text, markers: [] },
        });
      },
    },
  ],
});

oracleProperty({
  id: "L5 no throw",
  owns: [
    "src/lib.ts#upsertServer",
    "src/lib.ts#removeServer",
    "src/reader.ts#listInstalledServers",
  ],
  law: {
    statement:
      "For every history of upserts and removes on Cursor, Codex, or Grok Build project configs, edge inputs included, upsertServer and removeServer return { success, path } instead of throwing, and listInstalledServers resolves.",
    authority: AUTHORITY.noThrow,
    limits: `Whether success is true is judged by L1 and L2. ${TOML_LIMITS}`,
  },
  histories: {
    arbitrary: edgeInputs,
    ...RUNS,
    states: EDGE_STATES,
    measured: measuredBesides(EDGE_STATES),
    constructed: EDGE_CONSTRUCTED,
  },
  resolve,
  model,
  reached: (plan) => reached(plan),
  driver,
  timeout: TIMEOUT,
  check: (plan, trace) => checkNoThrow(plan, trace),
  calibrations: [
    {
      name: "the first call throws",
      law: LAW.noThrow,
      history: { constructed: "upsert a server named __proto__" },
      corrupt: (trace) =>
        replaceAt(trace, firstOf(trace, "call"), { step: 0, threw: "boom" }),
    },
  ],
});
