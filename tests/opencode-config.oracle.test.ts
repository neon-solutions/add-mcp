/*
This oracle owns OpenCode's two server maps in one config file, V1 `mcp.<name>`
and V2 `mcp.servers.<name>`, checked on the file and on `listInstalledServers`
after `upsertServer`, `removeServer`, and sync's rename
(`relocateOpenCodeServer`). It owns the OpenCode logic in
`src/opencode-config.ts`.

```ts
upsertServer("opencode", "neon", { url }, { local: true, cwd }) // → mcp.servers.neon when mcp.servers is the only map, else mcp.neon
upsertServer("opencode", "timeout", { url }, { local: true, cwd }) // → mcp.servers.timeout when mcp.timeout holds a setting
removeServer("opencode", "dup", { local: true, cwd }) // → deletes mcp.dup and mcp.servers.dup
relocateOpenCodeServer(path, "postgres", "pg") // → pg in postgres's map; throws, file unchanged, when pg is a different server
listInstalledServers({ agents: ["opencode"], cwd }) // → mcp.servers.dup, never the hidden mcp.dup
```

Where does a new server go in a file that has both maps? Into `mcp.<name>`,
although a file whose only map is `mcp.servers` gets `mcp.servers.<name>`, so
once the last V1 entry of a mixed file is removed the same call writes
`mcp.servers.neon`. Three parts decide every write. The native map is
`mcp.servers` when that object is not itself a server entry: a V1 file may hold
a server named `servers`. The legacy map is every other key of `mcp` that holds
a server. A setting slot is `mcp.timeout` holding a setting, or `mcp.servers`
holding the native map; a server named after one goes to the native map.

O1, the layout law: for every valid V1, V2, or mixed config, `upsertServer`
keeps an existing name in its map (the native one when both maps hold it) and
puts a new name where CHANGELOG 2.4.0 and the agents docs say ("Adding a new
name to a mixed file normally writes V1; names that collide with `mcp.servers`
or `mcp.timeout` settings use the native map when available"), `removeServer`
and the CLI's `removeOpenCodeServer` delete both copies of a listed name and
report `removed` exactly when the name was listed, and a rename keeps the server in its
source map, moves it into `mcp.servers` translating `enabled`/`disabled`, a
millisecond `timeout`, and OAuth field names when the new name lands on a
setting slot, deletes the alias when the new name holds the same server, and
fails leaving the file unchanged when it holds a different server or is an
`Object.prototype` name. Every write keeps `theme`, the `mcp.timeout` setting,
and JSONC comments outside the edited entry, including those inside the server
map. O2: after every step, `listInstalledServers` lists exactly the listed
servers, the native entry for a name in both maps. O3: invalid JSONC is refused
byte for byte. O4: a UTF-8 BOM file round-trips, and `removeServer` never
removes a non-server key under `mcp.servers`.

How the oracle knows. The model replays each step on three plain maps (legacy,
native, timeout setting) and predicts the whole parsed `mcp` object, the
surviving comment markers, and the listing; the driver reads the file back with
`jsonc-parser` after every step. Constructed histories start from mixed files,
duplicate names, `mcp.timeout` settings, V1 entries carrying `enabled`,
`disabled`, a millisecond `timeout`, and camelCase OAuth fields, and the
untyped entries `tests/opencode-config.test.ts` accepts as servers (only a
`url`, a `command` string or array, or only `enabled`/`disabled`).

Limits. Project installs only. Renames start from a listed server and a
different name. Without an `mcp.servers` map, a file whose `mcp.timeout` holds a
setting never sees the name `timeout`: `upsertServer` returns `success: false`
and the rename throws, both leaving the file unchanged. `removeServer` drops the
JSONC comments on the lines between the removed entry and its neighbors, so
in-map comments sit above and inside the map's first entry, which no step edits.
A V1 entry whose `timeout` is not a number, or whose `oauth` holds both
spellings of one field (`clientId` and `client_id`), is not generated: on a
rename onto a setting, `translateOpenCodeEntry` copies an object `timeout`
unchanged, drops any other non-number, and keeps whichever spelling comes first
in key order. Under `mcp.servers`, `upsertServer` overwrites a non-server key such as
`"note": "hello"` that `removeServer` refuses to remove, and a boolean
`enabled` or `disabled` key (like a string `url` or a `command`) makes
`isOpenCodeServerEntry` accept `mcp.servers` itself, so the file reads as V1
with one server named `servers`; neither is generated.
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
import {
  relocateOpenCodeServer,
  removeOpenCodeServer,
} from "../src/opencode-config.js";

type Layout = "v1" | "v2" | "mixed";
type TimeoutSetting = "none" | "number" | "object";
type Enablement = "none" | "enabled" | "enabled-false" | "disabled";
type OAuthShape = "none" | "client" | "full";
// The untyped server shapes tests/opencode-config.test.ts accepts.
const UNTYPED = {
  url: { url: "https://example.com/mcp" },
  "command-string": { command: "npx -y @neon/mcp" },
  "command-array": { command: ["npx", "-y", "@neon/mcp"] },
  "enabled-false": { enabled: false },
  disabled: { disabled: true },
} as const;
type Untyped = keyof typeof UNTYPED;

const NAMES = [
  "neon",
  "github",
  "keep",
  "postgres",
  "servers",
  "timeout",
] as const;
type Name = (typeof NAMES)[number];
const PROTOTYPE_NAMES = ["constructor", "toString", "__proto__"] as const;
type RenameTarget = Name | (typeof PROTOTYPE_NAMES)[number];

const NEON_URL = "https://mcp.neon.tech/mcp";
const KEEP_URL = "https://keep.example/mcp";
const TARGETS = [NEON_URL, "https://example.com/mcp", KEEP_URL, "npx"] as const;
type Target = (typeof TARGETS)[number];

interface Step {
  readonly kind: "upsert" | "remove";
  readonly name: Name;
  readonly remote: boolean;
  readonly target: Target;
  // A remove through removeOpenCodeServer, the CLI remove command's call.
  readonly direct?: boolean;
}

interface Rename {
  readonly from: Name;
  readonly to: RenameTarget;
}

interface History {
  readonly layout: Layout;
  readonly filename: "opencode.json" | "opencode.jsonc";
  readonly startMode: "absent" | "comments-only" | "data";
  readonly v1ServerNamedServers: boolean;
  readonly includeComment: boolean;
  readonly timeoutSetting: TimeoutSetting;
  readonly duplicate: boolean;
  readonly sharedIdentity: boolean;
  readonly legacyEnablement: Enablement;
  readonly legacyTimeout: boolean;
  readonly legacyOAuth: OAuthShape;
  readonly nativeExtras: boolean;
  readonly untyped: Untyped | null;
  readonly steps: ReadonlyArray<Step>;
  readonly rename: Rename | null;
}

type OpenCodeEntry = Record<string, unknown>;
type NamedEntry = readonly [string, OpenCodeEntry];

type Action =
  | Step
  | { readonly kind: "rename"; readonly from: Name; readonly to: RenameTarget };

// The parsed `mcp` object split into the three parts the law names. The
// timeout setting is `mcp.timeout` when it holds a setting, never a server.
interface StartDoc {
  readonly legacy: ReadonlyArray<NamedEntry>;
  readonly native: ReadonlyArray<NamedEntry> | null;
  readonly timeout: unknown;
}

interface Plan {
  readonly layout: Layout | "absent" | "comments-only";
  readonly filename: "opencode.json" | "opencode.jsonc";
  readonly startText: string | null;
  readonly start: StartDoc | null;
  readonly hasTheme: boolean;
  readonly markers: ReadonlyArray<string>;
  readonly untyped: Untyped | null;
  readonly actions: ReadonlyArray<Action>;
}

const MARKER = "oracle-opencode-comment-1";
const MARKER_MCP = "oracle-opencode-comment-mcp";
const MARKER_MAP = "oracle-opencode-comment-map";
const MARKER_ENTRY = "oracle-opencode-comment-entry";
const PINNED_URL = "https://pinned.example/mcp";

const step = fc.record<Step>(
  {
    kind: fc.constantFrom("upsert" as const, "remove" as const),
    name: fc.constantFrom(...NAMES),
    remote: fc.boolean(),
    target: fc.constantFrom(...TARGETS),
    direct: fc.boolean(),
  },
  { requiredKeys: ["kind", "name", "remote", "target"] },
);

const grammar = fc.record<History>({
  layout: fc.constantFrom("v1" as const, "v2" as const, "mixed" as const),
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
  timeoutSetting: fc.constantFrom(
    "none" as const,
    "number" as const,
    "object" as const,
  ),
  duplicate: fc.boolean(),
  sharedIdentity: fc.boolean(),
  legacyEnablement: fc.constantFrom(
    "none" as const,
    "enabled" as const,
    "enabled-false" as const,
    "disabled" as const,
  ),
  legacyTimeout: fc.boolean(),
  legacyOAuth: fc.constantFrom(
    "none" as const,
    "client" as const,
    "full" as const,
  ),
  nativeExtras: fc.boolean(),
  untyped: fc.option(
    fc.constantFrom(
      "url" as const,
      "command-string" as const,
      "command-array" as const,
      "enabled-false" as const,
      "disabled" as const,
    ),
    { nil: null },
  ),
  steps: fc.array(step, { minLength: 1, maxLength: 4 }),
  rename: fc.option(
    fc.record<Rename>({
      from: fc.constantFrom(...NAMES),
      to: fc.oneof(
        { weight: 4, arbitrary: fc.constantFrom(...NAMES) },
        { weight: 1, arbitrary: fc.constantFrom(...PROTOTYPE_NAMES) },
      ),
    }),
    { nil: null },
  ),
});

// A V1 entry as OpenCode V1 writes it, plus the fields a rename translates.
function legacyEntry(url: string, h: History): OpenCodeEntry {
  const entry: OpenCodeEntry = { type: "remote", url };
  if (h.legacyEnablement === "enabled") entry.enabled = true;
  if (h.legacyEnablement === "enabled-false") entry.enabled = false;
  if (h.legacyEnablement === "disabled") entry.disabled = true;
  if (h.legacyTimeout) entry.timeout = 15_000;
  if (h.legacyOAuth !== "none") {
    entry.oauth =
      h.legacyOAuth === "client"
        ? { clientId: "configured-client", clientSecret: "configured-secret" }
        : {
            clientId: "configured-client",
            clientSecret: "configured-secret",
            callbackPort: 19_876,
            redirectUri: "http://127.0.0.1:19876/callback",
            scope: "mcp:read",
          };
  }
  return entry;
}

function nativeKeep(h: History): OpenCodeEntry {
  return h.nativeExtras
    ? {
        type: "remote",
        url: KEEP_URL,
        disabled: true,
        timeout: { startup: 45_000, request: 15_000 },
        oauth: { client_id: "configured-client" },
      }
    : { type: "remote", url: KEEP_URL };
}

const PINNED: OpenCodeEntry = { type: "remote", url: PINNED_URL };

const json = (value: unknown) => JSON.stringify(value);
const member = (key: string, valueText: string) => `${json(key)}: ${valueText}`;

function block(
  pad: string,
  comment: string | null,
  members: ReadonlyArray<string>,
): string {
  const inner = `${pad}  `;
  const head = comment ? `${inner}// ${comment}\n` : "";
  return `{\n${head}${members.map((m) => inner + m).join(",\n")}\n${pad}}`;
}

// The first entry of the server map, with a comment above and inside it.
function pinnedMember(pad: string): string {
  return member(
    "pinned",
    block(pad, MARKER_ENTRY, [
      member("type", json("remote")),
      member("url", json(PINNED_URL)),
    ]),
  );
}

function entryMembers(entries: ReadonlyArray<NamedEntry>): Array<string> {
  return entries.map(([name, entry]) => member(name, json(entry)));
}

function touchesTimeout(h: History): boolean {
  return (
    h.steps.some((s) => s.kind === "upsert" && s.name === "timeout") ||
    h.rename?.to === "timeout"
  );
}

// A rename is legal only from a server listed after the steps, onto another
// name. Upserts in the domain always succeed and removes take a name out.
function legalActions(
  steps: ReadonlyArray<Step>,
  rename: Rename | null,
  startListed: ReadonlyArray<string>,
): ReadonlyArray<Action> {
  const listed = new Set(startListed);
  for (const s of steps) {
    if (s.kind === "upsert") listed.add(s.name);
    else listed.delete(s.name);
  }
  if (!rename || rename.from === rename.to || !listed.has(rename.from)) {
    return steps;
  }
  return [...steps, { kind: "rename", from: rename.from, to: rename.to }];
}

function resolve(h: History): Plan {
  if (h.startMode !== "data") {
    const absent = h.startMode === "absent";
    return {
      layout: h.startMode,
      filename: absent ? "opencode.json" : "opencode.jsonc",
      startText: absent ? null : `// ${MARKER}\n`,
      start: null,
      hasTheme: false,
      markers: absent ? [] : [MARKER],
      untyped: null,
      actions: legalActions(h.steps, h.rename, []),
    };
  }

  const comments = h.filename === "opencode.jsonc" && h.includeComment;
  // Without a native map, the name `timeout` beside a timeout setting is
  // outside the domain (see Limits), so such a history keeps no setting.
  const setting =
    h.layout === "v1" && touchesTimeout(h) ? "none" : h.timeoutSetting;
  const timeout: unknown =
    setting === "number"
      ? 5_000
      : setting === "object"
        ? { startup: 4_000 }
        : null;
  const timeoutMembers =
    timeout === null ? [] : [member("timeout", json(timeout))];
  const pinned = comments ? [["pinned", PINNED] as const] : [];

  let legacy: Array<NamedEntry> = [];
  let native: Array<NamedEntry> | null = null;
  let mcpText: string;
  const untyped: Array<NamedEntry> = h.untyped
    ? [["neon", { ...UNTYPED[h.untyped] }]]
    : [];
  if (h.layout === "v1") {
    legacy = [["keep", legacyEntry(KEEP_URL, h)], ...untyped];
    if (h.v1ServerNamedServers) {
      legacy.push([
        "servers",
        { type: "remote", url: "https://servers.example/mcp" },
      ]);
    }
    mcpText = block("  ", comments ? MARKER_MCP : null, [
      ...(comments ? [pinnedMember("    ")] : []),
      ...entryMembers(legacy),
      ...timeoutMembers,
    ]);
    legacy = [...pinned, ...legacy];
  } else {
    native = [["keep", nativeKeep(h)]];
    if (h.layout === "v2") native.push(...untyped);
    if (h.layout === "mixed") {
      legacy = [
        [
          "postgres",
          legacyEntry(
            h.sharedIdentity ? KEEP_URL : "https://postgres.example/mcp",
            h,
          ),
        ],
        ...untyped,
      ];
      if (h.duplicate) {
        native.push([
          "github",
          { type: "remote", url: "https://github-native.example/mcp" },
        ]);
        legacy.push([
          "github",
          {
            type: "remote",
            url: "https://github-legacy.example/mcp",
            enabled: true,
          },
        ]);
      }
    }
    const serversText = block("    ", comments ? MARKER_MAP : null, [
      ...(comments ? [pinnedMember("      ")] : []),
      ...entryMembers(native),
    ]);
    mcpText = block("  ", comments ? MARKER_MCP : null, [
      member("servers", serversText),
      ...entryMembers(legacy),
      ...timeoutMembers,
    ]);
    native = [...pinned, ...native];
  }

  const startText = `${block("", comments ? MARKER : null, [
    member("theme", json("dark")),
    member("mcp", mcpText),
  ])}\n`;
  const start: StartDoc = { legacy, native, timeout };
  const startListed = [
    ...legacy.map(([name]) => name),
    ...(native ?? []).map(([name]) => name),
  ];
  return {
    layout: h.layout,
    filename: h.filename,
    startText,
    start,
    hasTheme: true,
    markers: comments
      ? h.layout === "v1"
        ? [MARKER, MARKER_MCP, MARKER_ENTRY]
        : [MARKER, MARKER_MCP, MARKER_MAP, MARKER_ENTRY]
      : [],
    untyped: h.untyped,
    actions: legalActions(h.steps, h.rename, startListed),
  };
}

// The model's file: the three parts of `mcp`, or null before any `mcp` key.
interface Doc {
  readonly legacy: Map<string, OpenCodeEntry>;
  native: Map<string, OpenCodeEntry> | null;
  readonly timeout: unknown;
}

// CHANGELOG 2.4.0: "a native entry wins when the same name exists in both maps".
function listedOf(doc: Doc | null): Map<string, OpenCodeEntry> {
  const listed = new Map(doc?.native ?? []);
  for (const [name, entry] of doc?.legacy ?? []) {
    if (!listed.has(name)) listed.set(name, entry);
  }
  return listed;
}

// Agents docs: names that collide with `mcp.servers` or `mcp.timeout`
// settings use the native map when available.
function landsOnSetting(doc: Doc, name: string): boolean {
  return (
    doc.native !== null &&
    (name === "servers" || (name === "timeout" && doc.timeout !== null))
  );
}

// OpenCode V2 enables a server when `disabled` is omitted, so only V1 writes
// carry `enabled: true`.
function upsertEntry(s: Step, map: "legacy" | "native"): OpenCodeEntry {
  const entry: OpenCodeEntry = s.remote
    ? { type: "remote", url: s.target === "npx" ? NEON_URL : s.target }
    : {
        type: "local",
        command: ["npx", "-y", "@neon/mcp"],
        environment: {},
      };
  return map === "legacy" ? { ...entry, enabled: true } : entry;
}

// Decision 2026-09-07: same server identity means the same URL or command.
function identity(entry: OpenCodeEntry): string {
  if (typeof entry.url === "string" && entry.url !== "") return entry.url;
  if (typeof entry.command === "string") return entry.command;
  if (Array.isArray(entry.command)) return entry.command.join(" ");
  return "";
}

const OAUTH_NATIVE_NAMES: Readonly<Record<string, string>> = {
  clientId: "client_id",
  clientSecret: "client_secret",
  callbackPort: "callback_port",
  redirectUri: "redirect_uri",
};

// CHANGELOG 2.4.0: a rename onto a setting "translates `enabled`/`disabled`,
// V1 millisecond `timeout` to native `timeout.request`, and OAuth
// `clientId`/`client_id` field names".
function toNativeEntry(entry: OpenCodeEntry): OpenCodeEntry {
  const { enabled, disabled, timeout, oauth, ...rest } = entry;
  const next: OpenCodeEntry = { ...rest };
  if (enabled === false || disabled === true) next.disabled = true;
  if (typeof timeout === "number") next.timeout = { request: timeout };
  if (oauth && typeof oauth === "object") {
    next.oauth = Object.fromEntries(
      Object.entries(oauth).map(([key, value]) => [
        OAUTH_NATIVE_NAMES[key] ?? key,
        value,
      ]),
    );
  }
  return next;
}

function enablementOf(entry: OpenCodeEntry): Enablement {
  if (entry.enabled === false) return "enabled-false";
  if (entry.disabled === true) return "disabled";
  return entry.enabled === true ? "enabled" : "none";
}

function deleteEverywhere(doc: Doc, name: string): void {
  doc.legacy.delete(name);
  doc.native?.delete(name);
}

function rawMcp(doc: Doc | null): Record<string, unknown> | null {
  if (!doc) return null;
  const raw: Record<string, unknown> = Object.fromEntries(doc.legacy);
  if (doc.timeout !== null) raw.timeout = doc.timeout;
  if (doc.native) raw.servers = Object.fromEntries(doc.native);
  return raw;
}

const byName = ([a]: NamedEntry, [b]: NamedEntry) =>
  a < b ? -1 : a > b ? 1 : 0;

interface ExpectedStep {
  readonly ok: boolean;
  readonly errorName: string | null;
  readonly removed: boolean | null;
  readonly fileExists: boolean;
  readonly mcp: Record<string, unknown> | null;
  readonly theme: string | null;
  readonly markers: ReadonlyArray<string>;
  readonly listed: ReadonlyArray<NamedEntry>;
  // Model-only label of the documented rule the step followed, read by reach.
  readonly rule: string;
}

// Each step runs on the model's file and returns whether it succeeded and
// the rule that decided it. Only a rename can fail inside the domain.
function apply(
  doc: Doc | null,
  action: Action,
): { doc: Doc | null; rule: string; ok: boolean } {
  if (action.kind === "rename") return applyRename(doc, action);
  const listed = listedOf(doc);
  if (action.kind === "remove") {
    if (!doc || !listed.has(action.name)) {
      return { doc, rule: "remove-unlisted", ok: true };
    }
    const both = doc.legacy.has(action.name) && !!doc.native?.has(action.name);
    deleteEverywhere(doc, action.name);
    return { doc, rule: both ? "remove-duplicate" : "remove-listed", ok: true };
  }

  const next: Doc = doc ?? { legacy: new Map(), native: null, timeout: null };
  const name = action.name;
  const mixed = next.native !== null && next.legacy.size > 0;
  let map: "legacy" | "native";
  let rule: string;
  if (next.native?.has(name)) {
    map = "native";
    rule = next.legacy.has(name)
      ? "upsert-native-duplicate"
      : "upsert-native-existing";
  } else if (next.legacy.has(name)) {
    map = "legacy";
    rule = "upsert-legacy-existing";
  } else if (landsOnSetting(next, name)) {
    map = "native";
    rule = `upsert-native-setting-${name}`;
  } else if (next.native !== null && next.legacy.size === 0) {
    map = "native";
    rule = "upsert-native-only-map";
  } else {
    map = "legacy";
    rule = mixed ? "upsert-legacy-new-mixed" : "upsert-legacy-new";
  }
  const entry = upsertEntry(action, map);
  if (map === "native") next.native?.set(name, entry);
  else next.legacy.set(name, entry);
  return { doc: next, rule, ok: true };
}

function applyRename(
  doc: Doc | null,
  action: Rename,
): { doc: Doc | null; rule: string; ok: boolean } {
  const listed = listedOf(doc);
  // Decision 2026-12-02: sync refuses to rename an OpenCode server to an
  // Object.prototype name.
  const source = listed.get(action.from);
  if (!doc || !source) throw new Error("rename source is not listed");
  if ((PROTOTYPE_NAMES as ReadonlyArray<string>).includes(action.to)) {
    return { doc, rule: "rename-prototype", ok: false };
  }
  // Decision 2026-09-07: the alias is deleted only when the destination name
  // holds the same server; a different server there is an error.
  const dest = listed.get(action.to);
  if (dest) {
    if (identity(source) !== "" && identity(source) === identity(dest)) {
      deleteEverywhere(doc, action.from);
      const rule =
        typeof source.url === "string"
          ? "rename-same-server"
          : "rename-same-command";
      return { doc, rule, ok: true };
    }
    return { doc, rule: "rename-different-server", ok: false };
  }
  // Decision 2026-09-07: a rename keeps the server in its source map unless
  // the new name lands on a setting slot.
  const sourceMap = doc.native?.has(action.from) ? "native" : "legacy";
  const both = sourceMap === "native" && doc.legacy.has(action.from);
  const onSetting = landsOnSetting(doc, action.to);
  const destMap = onSetting ? "native" : sourceMap;
  const written =
    sourceMap === "legacy" && destMap === "native"
      ? toNativeEntry(source)
      : { ...source };
  deleteEverywhere(doc, action.from);
  if (destMap === "native") doc.native?.set(action.to, written);
  else doc.legacy.set(action.to, written);
  const rule =
    sourceMap === "legacy" && destMap === "native"
      ? `rename-translated-${enablementOf(source)}`
      : onSetting
        ? "rename-native-onto-setting"
        : both
          ? "rename-duplicate-source"
          : `rename-kept-${sourceMap}`;
  return { doc, rule, ok: true };
}

function model(plan: Plan) {
  let doc: Doc | null = plan.start
    ? {
        legacy: new Map(plan.start.legacy),
        native: plan.start.native ? new Map(plan.start.native) : null,
        timeout: plan.start.timeout,
      }
    : null;
  let fileExists = plan.startText !== null;
  return {
    steps: plan.actions.map((action): ExpectedStep => {
      const result = apply(doc, action);
      doc = result.doc;
      if (action.kind === "upsert") fileExists = true;
      return {
        ok: result.ok,
        errorName: result.ok ? null : "Error",
        removed:
          action.kind === "remove" ? result.rule !== "remove-unlisted" : null,
        fileExists,
        mcp: fileExists ? rawMcp(doc) : null,
        theme: fileExists && plan.hasTheme ? "dark" : null,
        markers: fileExists ? plan.markers : [],
        listed: [...listedOf(doc).entries()].sort(byName),
        rule: result.rule,
      };
    }),
  };
}

const STATES = {
  v1: "V1 mcp.<name> layout",
  v2: "V2 mcp.servers.<name> layout",
  mixed: "mixed V1/V2 file",
  v1ServersCollision: "V1 server literally named servers",
  timeoutSetting: "mcp.timeout setting beside the servers",
  duplicate: "name held by both maps",
  untypedUrl: "untyped server entry with a url",
  untypedCommandString: "untyped server entry with a command string",
  untypedCommandArray: "untyped server entry with a command array",
  untypedEnabledFalse: "enablement-only server entry enabled:false",
  untypedDisabled: "enablement-only server entry disabled:true",
  jsoncComment: "JSONC comment preserved",
  mapComment: "JSONC comments inside the server map and a server entry",
  commentsOnly: "comment-only opencode.jsonc",
  fileAbsent: "no opencode config file",
  upsertNew: "upsert new server",
  upsertDuplicate: "upsert of a name in both maps writes the native entry",
  mixedNewLegacy: "new name in a mixed file written to mcp.<name>",
  onlyNativeMap: "new name written to mcp.servers once no V1 entry is left",
  upsertTimeoutSetting:
    "name timeout beside an mcp.timeout setting written to mcp.servers",
  upsertServersSetting:
    "name servers beside the native map written to mcp.servers",
  removePresent: "remove present server",
  removeAbsent: "remove absent server",
  removeDuplicate: "remove deletes both copies of a name",
  removeDirect: "remove through removeOpenCodeServer",
  removeDirectMissing: "removeOpenCodeServer on a missing file",
  renameKeptLegacy: "rename keeps a V1 server in mcp",
  renameKeptNative: "rename keeps a native server in mcp.servers",
  renameDuplicate: "rename of a name in both maps deletes the hidden V1 copy",
  renameTranslates:
    "rename onto a setting translates enabled:false, timeout, and OAuth",
  renameTranslatesDisabled: "rename onto a setting keeps disabled:true",
  renameTranslatesEnabled: "rename onto a setting drops enabled:true",
  renameNativeOntoSetting:
    "rename of a native server onto a setting name stays native",
  renameSameServer: "rename onto the same server deletes the alias",
  renameSameCommand: "rename onto the same local command deletes the alias",
  renameDifferentServer: "rename onto a different server is refused",
  renamePrototype: "rename to an Object.prototype name is refused",
} as const;
const ALL_STATES: ReadonlyArray<string> = Object.values(STATES);
const UNTYPED_STATES: Readonly<Record<Untyped, string>> = {
  url: STATES.untypedUrl,
  "command-string": STATES.untypedCommandString,
  "command-array": STATES.untypedCommandArray,
  "enabled-false": STATES.untypedEnabledFalse,
  disabled: STATES.untypedDisabled,
};
const MEASURED = {
  renameTranslatesPlain:
    "rename onto a setting translates an entry without enablement",
} as const;

const RULE_STATES: Readonly<Record<string, ReadonlyArray<string>>> = {
  "upsert-native-duplicate": [STATES.upsertDuplicate],
  "upsert-native-setting-timeout": [
    STATES.upsertNew,
    STATES.upsertTimeoutSetting,
  ],
  "upsert-native-setting-servers": [
    STATES.upsertNew,
    STATES.upsertServersSetting,
  ],
  "upsert-native-only-map": [STATES.upsertNew],
  "upsert-legacy-new": [STATES.upsertNew],
  "upsert-legacy-new-mixed": [STATES.upsertNew, STATES.mixedNewLegacy],
  "remove-listed": [STATES.removePresent],
  "remove-duplicate": [STATES.removePresent, STATES.removeDuplicate],
  "remove-unlisted": [STATES.removeAbsent],
  "rename-kept-legacy": [STATES.renameKeptLegacy],
  "rename-kept-native": [STATES.renameKeptNative],
  "rename-duplicate-source": [STATES.renameKeptNative, STATES.renameDuplicate],
  "rename-translated-enabled-false": [STATES.renameTranslates],
  "rename-translated-disabled": [STATES.renameTranslatesDisabled],
  "rename-translated-enabled": [STATES.renameTranslatesEnabled],
  "rename-translated-none": [MEASURED.renameTranslatesPlain],
  "rename-native-onto-setting": [STATES.renameNativeOntoSetting],
  "rename-same-server": [STATES.renameSameServer],
  "rename-same-command": [STATES.renameSameServer, STATES.renameSameCommand],
  "rename-different-server": [STATES.renameDifferentServer],
  "rename-prototype": [STATES.renamePrototype],
};

function reached(
  plan: Plan,
  _trace: ReadonlyArray<Observation>,
  expected: ReturnType<typeof model>,
): Array<string> {
  const s = new Set<string>();
  if (plan.layout === "absent") s.add(STATES.fileAbsent);
  else if (plan.layout === "comments-only") s.add(STATES.commentsOnly);
  else s.add(STATES[plan.layout]);
  if (plan.layout === "absent" || plan.layout === "comments-only") {
    s.add(STATES.v1);
  }
  const start = plan.start;
  if (start) {
    const native = new Set((start.native ?? []).map(([name]) => name));
    if (start.native === null && start.legacy.some(([n]) => n === "servers")) {
      s.add(STATES.v1ServersCollision);
    }
    if (start.timeout !== null) s.add(STATES.timeoutSetting);
    if (start.legacy.some(([name]) => native.has(name))) {
      s.add(STATES.duplicate);
    }
  }
  if (plan.untyped) s.add(UNTYPED_STATES[plan.untyped]);
  if (plan.markers.includes(MARKER)) s.add(STATES.jsoncComment);
  if (plan.markers.includes(MARKER_ENTRY)) s.add(STATES.mapComment);
  for (const [i, exp] of expected.steps.entries()) {
    for (const state of RULE_STATES[exp.rule] ?? []) s.add(state);
    const action = plan.actions[i];
    if (action?.kind === "remove" && action.direct) {
      s.add(STATES.removeDirect);
      const existed =
        i === 0
          ? plan.startText !== null
          : (expected.steps[i - 1]?.fileExists ?? false);
      if (!existed) s.add(STATES.removeDirectMissing);
    }
    if (
      exp.rule === "upsert-native-only-map" &&
      plan.layout === "mixed" &&
      expected.steps.slice(0, i).some((e) => e.rule === "remove-listed")
    ) {
      s.add(STATES.onlyNativeMap);
    }
  }
  return [...s];
}

interface StepObs {
  readonly step: number;
  readonly ok: boolean;
  readonly errorName: string | null;
  readonly removed: boolean | null;
  readonly fileExists: boolean;
  readonly mcp: Record<string, unknown> | null;
  readonly theme: string | null;
  readonly markers: ReadonlyArray<string>;
  readonly listedEntries: ReadonlyArray<NamedEntry> | null;
  readonly listError?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (JSON.parse(JSON.stringify(value)) as Record<string, unknown>)
    : null;
}

// Runs each action on a real project directory and reads the file back after
// every step; O2's driver also lists the servers. The rename is sync's own
// entry point; its error is recorded by name so a runtime fault cannot pass
// for the documented refusal.
const makeDriver = (listing: boolean) =>
  async function driver(
    plan: Plan,
    observe: (checkpoint: string, value: unknown) => void,
  ) {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-opencode-oracle-"));
    try {
      let path = join(cwd, plan.filename);
      if (plan.startText !== null) {
        writeFileSync(path, plan.startText);
      }
      for (const [i, action] of plan.actions.entries()) {
        let ok: boolean;
        let errorName: string | null = null;
        let removed: boolean | null = null;
        if (action.kind === "rename") {
          try {
            relocateOpenCodeServer(path, action.from, action.to);
            ok = true;
          } catch (error) {
            ok = false;
            errorName = error instanceof Error ? error.name : typeof error;
          }
        } else if (action.kind === "remove" && action.direct) {
          removed = removeOpenCodeServer(path, action.name);
          ok = true;
        } else if (action.kind === "remove") {
          const res = removeServer("opencode", action.name, {
            local: true,
            cwd,
          });
          ok = res.success;
          removed = res.removed;
          if (res.path) path = res.path;
        } else {
          const res = upsertServer(
            "opencode",
            action.name,
            action.remote
              ? {
                  type: "http",
                  url: action.target === "npx" ? NEON_URL : action.target,
                }
              : { command: "npx", args: ["-y", "@neon/mcp"] },
            { local: true, cwd },
          );
          ok = res.success;
          if (res.path) path = res.path;
        }

        const fileExists = existsSync(path);
        let mcp: Record<string, unknown> | null = null;
        let theme: string | null = null;
        let markers: ReadonlyArray<string> = [];
        if (fileExists) {
          const raw = readFileSync(path, "utf-8");
          markers = plan.markers.filter((m) => raw.includes(m));
          const parsed = asRecord(jsonc.parse(raw));
          mcp = asRecord(parsed?.mcp);
          theme = typeof parsed?.theme === "string" ? parsed.theme : null;
        }

        const entry = listing
          ? (await listInstalledServers({ agents: ["opencode"], cwd }))[0]
          : undefined;
        const listedEntries = listing
          ? (entry?.servers ?? [])
              .map((x): NamedEntry => [x.serverName, asRecord(x.config) ?? {}])
              .sort(byName)
          : null;
        observe("step", {
          step: i,
          ok,
          errorName,
          removed,
          fileExists,
          mcp,
          theme,
          markers,
          listedEntries,
          ...(entry?.error ? { listError: entry.error } : {}),
        } satisfies StepObs);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };

const NO_OP: Step = {
  kind: "remove",
  name: "neon",
  remote: true,
  target: "npx",
};

const HISTORIES: ReadonlyArray<ConstructedHistory<History>> = [
  {
    name: "V2 layout with JSONC comment, upsert and remove",
    enters: [
      STATES.v2,
      STATES.jsoncComment,
      STATES.mapComment,
      STATES.upsertNew,
      STATES.removePresent,
    ],
    build: (base): History => ({
      ...base,
      layout: "v2",
      filename: "opencode.jsonc",
      startMode: "data",
      includeComment: true,
      steps: [
        { kind: "upsert", name: "neon", remote: true, target: NEON_URL },
        { kind: "remove", name: "keep", remote: true, target: "npx" },
      ],
      rename: null,
    }),
  },
  {
    name: "V1 layout with server literally named servers",
    enters: [STATES.v1, STATES.v1ServersCollision, STATES.upsertNew],
    build: (base): History => ({
      ...base,
      layout: "v1",
      filename: "opencode.json",
      startMode: "data",
      v1ServerNamedServers: true,
      includeComment: false,
      steps: [{ kind: "upsert", name: "neon", remote: true, target: NEON_URL }],
      rename: null,
    }),
  },
  {
    name: "V1 layout with comments inside the server map, remove and upsert",
    enters: [
      STATES.v1,
      STATES.mapComment,
      STATES.removePresent,
      STATES.upsertNew,
    ],
    build: (base): History => ({
      ...base,
      layout: "v1",
      filename: "opencode.jsonc",
      startMode: "data",
      includeComment: true,
      steps: [
        { kind: "remove", name: "keep", remote: true, target: "npx" },
        { kind: "upsert", name: "neon", remote: false, target: "npx" },
      ],
      rename: null,
    }),
  },
  {
    name: "comment-only opencode.jsonc",
    enters: [STATES.commentsOnly, STATES.jsoncComment, STATES.upsertNew],
    build: (base): History => ({
      ...base,
      layout: "v1",
      filename: "opencode.jsonc",
      startMode: "comments-only",
      includeComment: true,
      steps: [{ kind: "upsert", name: "neon", remote: true, target: NEON_URL }],
      rename: null,
    }),
  },
  {
    name: "absent file with remove then upsert",
    enters: [STATES.fileAbsent, STATES.removeAbsent, STATES.upsertNew],
    build: (base): History => ({
      ...base,
      startMode: "absent",
      steps: [
        { kind: "remove", name: "github", remote: true, target: "npx" },
        { kind: "upsert", name: "neon", remote: false, target: "npx" },
      ],
      rename: null,
    }),
  },
  {
    name: "mixed file adds a new name as mcp.<name>",
    enters: [STATES.mixed, STATES.mixedNewLegacy, STATES.upsertNew],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      steps: [{ kind: "upsert", name: "neon", remote: true, target: NEON_URL }],
      rename: null,
    }),
  },
  {
    name: "mixed file with a name in both maps, upsert then remove",
    enters: [
      STATES.mixed,
      STATES.duplicate,
      STATES.upsertDuplicate,
      STATES.removeDuplicate,
    ],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      duplicate: true,
      steps: [
        { kind: "upsert", name: "github", remote: false, target: "npx" },
        { kind: "remove", name: "github", remote: true, target: "npx" },
      ],
      rename: null,
    }),
  },
  {
    name: "mixed file without V1 entries adds new names to mcp.servers",
    enters: [STATES.mixed, STATES.onlyNativeMap, STATES.removePresent],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      duplicate: false,
      steps: [
        { kind: "remove", name: "postgres", remote: true, target: "npx" },
        { kind: "upsert", name: "neon", remote: true, target: NEON_URL },
      ],
      rename: null,
    }),
  },
  {
    name: "mixed file with mcp.timeout setting upserts timeout into mcp.servers",
    enters: [STATES.timeoutSetting, STATES.upsertTimeoutSetting],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      timeoutSetting: "object",
      steps: [
        { kind: "upsert", name: "timeout", remote: true, target: NEON_URL },
      ],
      rename: null,
    }),
  },
  {
    name: "mixed file upserts servers into mcp.servers",
    enters: [STATES.mixed, STATES.upsertServersSetting],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      steps: [
        { kind: "upsert", name: "servers", remote: false, target: "npx" },
      ],
      rename: null,
    }),
  },
  {
    name: "rename keeps a V1 server in mcp of a mixed file",
    enters: [STATES.renameKeptLegacy],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      steps: [NO_OP],
      rename: { from: "postgres", to: "neon" },
    }),
  },
  {
    name: "rename keeps a native server in mcp.servers of a mixed file",
    enters: [STATES.renameKeptNative],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      duplicate: false,
      steps: [NO_OP],
      rename: { from: "keep", to: "neon" },
    }),
  },
  {
    name: "rename of a name in both maps deletes the hidden V1 copy",
    enters: [STATES.duplicate, STATES.renameDuplicate],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      duplicate: true,
      steps: [NO_OP],
      rename: { from: "github", to: "neon" },
    }),
  },
  {
    name: "rename onto mcp.timeout translates enabled:false, timeout, and OAuth",
    enters: [STATES.timeoutSetting, STATES.renameTranslates],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      timeoutSetting: "object",
      legacyEnablement: "enabled-false",
      legacyTimeout: true,
      legacyOAuth: "full",
      steps: [NO_OP],
      rename: { from: "postgres", to: "timeout" },
    }),
  },
  {
    name: "rename onto mcp.servers keeps disabled:true",
    enters: [STATES.renameTranslatesDisabled],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      legacyEnablement: "disabled",
      legacyTimeout: false,
      legacyOAuth: "client",
      steps: [NO_OP],
      rename: { from: "postgres", to: "servers" },
    }),
  },
  {
    name: "rename onto a numeric mcp.timeout drops enabled:true",
    enters: [STATES.renameTranslatesEnabled],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      timeoutSetting: "number",
      legacyEnablement: "enabled",
      steps: [NO_OP],
      rename: { from: "postgres", to: "timeout" },
    }),
  },
  {
    name: "rename of a native server onto mcp.timeout stays native",
    enters: [STATES.v2, STATES.renameNativeOntoSetting],
    build: (base): History => ({
      ...base,
      layout: "v2",
      startMode: "data",
      timeoutSetting: "object",
      nativeExtras: true,
      steps: [NO_OP],
      rename: { from: "keep", to: "timeout" },
    }),
  },
  {
    name: "rename onto the same server deletes the alias",
    enters: [STATES.renameSameServer],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      sharedIdentity: true,
      legacyEnablement: "enabled-false",
      legacyTimeout: true,
      legacyOAuth: "full",
      nativeExtras: true,
      steps: [NO_OP],
      rename: { from: "postgres", to: "keep" },
    }),
  },
  {
    name: "rename onto the same local command deletes the alias",
    enters: [STATES.renameSameServer, STATES.renameSameCommand],
    build: (base): History => ({
      ...base,
      layout: "v2",
      startMode: "data",
      steps: [
        { kind: "upsert", name: "github", remote: false, target: "npx" },
        { kind: "upsert", name: "neon", remote: false, target: "npx" },
      ],
      rename: { from: "neon", to: "github" },
    }),
  },
  {
    name: "removeOpenCodeServer on a missing file, then on the written file",
    enters: [
      STATES.fileAbsent,
      STATES.removeDirect,
      STATES.removeDirectMissing,
      STATES.removeAbsent,
      STATES.removePresent,
    ],
    build: (base): History => ({
      ...base,
      startMode: "absent",
      steps: [
        {
          kind: "remove",
          name: "neon",
          remote: true,
          target: "npx",
          direct: true,
        },
        { kind: "upsert", name: "neon", remote: true, target: NEON_URL },
        {
          kind: "remove",
          name: "neon",
          remote: true,
          target: "npx",
          direct: true,
        },
      ],
      rename: null,
    }),
  },
  {
    name: "untyped url entry renamed onto the same url",
    enters: [STATES.untypedUrl, STATES.renameSameServer],
    build: (base): History => ({
      ...base,
      layout: "v1",
      startMode: "data",
      untyped: "url",
      steps: [
        {
          kind: "upsert",
          name: "github",
          remote: true,
          target: "https://example.com/mcp",
        },
      ],
      rename: { from: "neon", to: "github" },
    }),
  },
  {
    name: "untyped command string renamed onto the same local command",
    enters: [STATES.untypedCommandString, STATES.renameSameCommand],
    build: (base): History => ({
      ...base,
      layout: "v1",
      startMode: "data",
      untyped: "command-string",
      steps: [{ kind: "upsert", name: "github", remote: false, target: "npx" }],
      rename: { from: "neon", to: "github" },
    }),
  },
  {
    name: "untyped command array renamed in mcp",
    enters: [STATES.untypedCommandArray, STATES.renameKeptLegacy],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      untyped: "command-array",
      steps: [{ kind: "remove", name: "keep", remote: true, target: "npx" }],
      rename: { from: "neon", to: "keep" },
    }),
  },
  {
    name: "rename onto an enablement-only entry is refused",
    enters: [STATES.untypedEnabledFalse, STATES.renameDifferentServer],
    build: (base): History => ({
      ...base,
      layout: "v2",
      startMode: "data",
      untyped: "enabled-false",
      steps: [
        { kind: "remove", name: "postgres", remote: true, target: "npx" },
      ],
      rename: { from: "keep", to: "neon" },
    }),
  },
  {
    name: "enablement-only disabled entry renamed onto mcp.servers",
    enters: [STATES.untypedDisabled, STATES.renameTranslatesDisabled],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      duplicate: false,
      untyped: "disabled",
      steps: [{ kind: "remove", name: "github", remote: true, target: "npx" }],
      rename: { from: "neon", to: "servers" },
    }),
  },
  {
    name: "rename onto a different server is refused",
    enters: [STATES.renameDifferentServer],
    build: (base): History => ({
      ...base,
      layout: "mixed",
      startMode: "data",
      sharedIdentity: false,
      steps: [NO_OP],
      rename: { from: "postgres", to: "keep" },
    }),
  },
  {
    name: "rename to an Object.prototype name is refused",
    enters: [STATES.renamePrototype],
    build: (base): History => ({
      ...base,
      layout: "v2",
      startMode: "data",
      steps: [NO_OP],
      rename: { from: "keep", to: "constructor" },
    }),
  },
];

// The untyped entry is named neon, which most constructed histories upsert as
// a new name, so it is present only where a history sets it.
const CONSTRUCTED = HISTORIES.map(
  (c): ConstructedHistory<History> => ({
    ...c,
    build: (base) => c.build({ ...base, untyped: null }),
  }),
);

const RUNS = { runs: 18, fixedSeeds: [20261210], bases: 5 } as const;
const TIMEOUT = 60_000;
const LIMITS =
  "Project installs only. Renames start from a listed server and a different name. Without an mcp.servers map, a file whose mcp.timeout holds a setting never sees the name timeout: upsertServer returns success: false and relocateOpenCodeServer throws, both leaving the file unchanged. removeServer drops the JSONC comments on the lines between the removed entry and its neighbors, so in-map comments sit above and inside the map's first entry, which no step edits. A V1 entry whose timeout is not a number, or whose oauth holds both spellings of one field (clientId and client_id), is not generated: on a rename onto a setting, translateOpenCodeEntry copies an object timeout unchanged, drops any other non-number, and keeps whichever spelling comes first in key order. Non-server keys under mcp.servers are O4's domain.";

const DOCS_AUTHORITY =
  'CHANGELOG.md 2.4.0: "read and write OpenCode V2 `mcp.servers` configs, including mixed V1/V2 files. Existing V1 `mcp.<name>` entries stay in that shape; a native entry wins when the same name exists in both maps. New files still use the V1 shape. A rename keeps the server in its existing map; if the destination name already exists for the same server, the alias is removed. If that name is a different server, the rename fails and both entries stay. ... A rename onto `mcp.timeout` / `mcp.servers` settings translates `enabled`/`disabled`, V1 millisecond `timeout` to native `timeout.request`, and OAuth `clientId`/`client_id` field names." web/content/docs/05-agents.mdx (OpenCode): "`mcp.servers.<name>` when that native map is already there. In a mixed file, a native entry wins over a legacy entry with the same name. Adding a new name to a mixed file normally writes V1; names that collide with `mcp.servers` or `mcp.timeout` settings use the native map when available. Renames keep the existing map unless the destination collides with those settings." README.md (OpenCode) states the same.';
const DECISION_AUTHORITY =
  "Decision by Andre Landgraf (GitHub andrelandgraf), 2026-09-07: keep one opencode agent, preserve the V1 or V2 shape of the file, and let a native entry win on duplicate names; removing a name deletes both maps so a hidden V1 copy cannot reappear (#113). Decision by Andre Landgraf (GitHub andrelandgraf), 2026-09-07: renaming an OpenCode server keeps it in mcp or mcp.servers according to the source entry; a rename onto mcp.timeout / mcp.servers settings uses the native map when that map exists and translates enablement, timeout, and OAuth field names (#113). Decision by Andre Landgraf (GitHub andrelandgraf), 2026-09-07: relocateOpenCodeServer deletes the source only when the destination name already exists and is the same server identity (URL or command); a different server at that name is an error and both entries stay (#113). Decision by Andre Landgraf (GitHub andrelandgraf), 2026-12-02: sync refuses to rename an OpenCode server to an Object.prototype property name (#146).";

const O1_LAW = "O1 OpenCode layout preservation";

function stepObservations(trace: ReadonlyArray<Observation>): Array<StepObs> {
  return trace
    .filter((o) => o.checkpoint === "step")
    .map((o) => o.value as StepObs);
}

function corruptStep(
  index: (trace: ReadonlyArray<Observation>) => number,
  change: (obs: StepObs) => StepObs,
) {
  return (trace: ReadonlyArray<Observation>) => {
    const at = index(trace);
    return trace.map((o, idx) =>
      idx === at
        ? { checkpoint: o.checkpoint, value: change(o.value as StepObs) }
        : o,
    );
  };
}
const first = () => 0;
const last = (trace: ReadonlyArray<Observation>) => trace.length - 1;

function withMcp(
  obs: StepObs,
  edit: (mcp: Record<string, unknown>) => Record<string, unknown>,
): StepObs {
  return { ...obs, mcp: edit({ ...(obs.mcp ?? {}) }) };
}

function servers(mcp: Record<string, unknown>): Record<string, unknown> {
  return { ...((mcp.servers as Record<string, unknown> | undefined) ?? {}) };
}

oracleProperty({
  id: "O1 OpenCode preserves V1/V2 layout, unrelated keys, and JSONC comments",
  owns: [
    "src/opencode-config.ts#readOpenCodeLayout",
    "src/opencode-config.ts#resolveOpenCodeUpsertKey",
    "src/opencode-config.ts#removeOpenCodeServer",
    "src/opencode-config.ts#relocateOpenCodeServer",
  ],
  law: {
    statement:
      "For every valid V1 (mcp.<name>), V2 (mcp.servers.<name>), or mixed OpenCode config, including a V1 server named 'servers', an mcp.timeout setting, and a name held by both maps: upsertServer succeeds, keeps an existing name in its map (the native one when both hold it), and writes a new name to mcp.servers when that is the only map or the name collides with an mcp.timeout or mcp.servers setting, else to mcp.<name>; removeServer and removeOpenCodeServer succeed, delete both copies of a listed name, and report removed exactly when the name was listed; renaming a listed server (relocateOpenCodeServer) to another name keeps it in its source map, moves it into mcp.servers translating enabled/disabled, millisecond timeout, and OAuth field names when the new name collides with those settings, deletes the alias when the new name holds the same server (URL or command), and fails leaving the file unchanged when that name holds a different server or is an Object.prototype name. Every step keeps unrelated top-level keys, the mcp.timeout setting, and JSONC comments outside the edited entry, including comments inside the server map.",
    authority: `tests/opencode-config.test.ts, src/opencode-config.ts V1/V2 schema support, and src/lib.ts RemoveServerResult.removed: boolean. ${DOCS_AUTHORITY} ${DECISION_AUTHORITY} CHANGELOG.md 2.7.0: "JSON and JSONC configs ... keep the comments inside their server map when a server is added or replaced."`,
    limits: LIMITS,
  },
  histories: {
    arbitrary: grammar,
    ...RUNS,
    states: ALL_STATES,
    measured: Object.values(MEASURED),
    constructed: CONSTRUCTED,
  },
  resolve,
  model,
  reached,
  driver: makeDriver(false),
  timeout: TIMEOUT,
  // Compares the whole parsed `mcp` object, so a server in the wrong map, a
  // dropped timeout setting, a hidden V1 copy left behind, or an untranslated
  // field all differ at the step that caused them.
  check: (_plan, trace, expected): Verdict => {
    const obs = stepObservations(trace);
    for (const [i, exp] of expected.steps.entries()) {
      const rec = obs[i];
      if (!rec) {
        return violation(
          `step ${i} missing`,
          "expected step observation was not recorded",
          O1_LAW,
          { actual: obs.length, expected: expected.steps.length },
        );
      }
      const diff = differs(
        `step ${i} file`,
        O1_LAW,
        {
          ok: rec.ok,
          errorName: rec.errorName,
          removed: rec.removed,
          fileExists: rec.fileExists,
          mcp: rec.mcp,
          theme: rec.theme,
          markers: rec.markers,
        },
        {
          ok: exp.ok,
          errorName: exp.errorName,
          removed: exp.removed,
          fileExists: exp.fileExists,
          mcp: exp.mcp,
          theme: exp.theme,
          markers: exp.markers,
        },
        `OpenCode file after ${exp.rule} disagreed with the model`,
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "V2 server written outside mcp.servers",
      law: O1_LAW,
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: corruptStep(first, (obs) =>
        withMcp(obs, (mcp) => {
          const { neon, ...rest } = servers(mcp);
          return { ...mcp, neon, servers: rest };
        }),
      ),
    },
    {
      name: "V2 layout downgraded to V1",
      law: O1_LAW,
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: corruptStep(first, (obs) =>
        withMcp(obs, (mcp) => {
          const { servers: _servers, ...rest } = mcp;
          return { ...rest, ...servers(mcp) };
        }),
      ),
    },
    {
      name: "comment inside the V1 server map dropped",
      law: O1_LAW,
      history: {
        constructed:
          "V1 layout with comments inside the server map, remove and upsert",
      },
      corrupt: corruptStep(first, (obs) => ({
        ...obs,
        markers: obs.markers.filter((m) => m !== MARKER_MCP),
      })),
    },
    {
      name: "remove leaves the hidden V1 copy of a name in both maps",
      law: O1_LAW,
      history: {
        constructed: "mixed file with a name in both maps, upsert then remove",
      },
      corrupt: corruptStep(last, (obs) =>
        withMcp(obs, (mcp) => ({
          ...mcp,
          github: {
            type: "remote",
            url: "https://github-legacy.example/mcp",
            enabled: true,
          },
        })),
      ),
    },
    {
      name: "rename onto mcp.timeout keeps V1 enabled:false",
      law: O1_LAW,
      history: {
        constructed:
          "rename onto mcp.timeout translates enabled:false, timeout, and OAuth",
      },
      corrupt: corruptStep(last, (obs) =>
        withMcp(obs, (mcp) => {
          const map = servers(mcp);
          const { disabled: _disabled, ...entry } =
            map.timeout as OpenCodeEntry;
          return {
            ...mcp,
            servers: { ...map, timeout: { ...entry, enabled: false } },
          };
        }),
      ),
    },
    {
      name: "rename onto a different server reported success",
      law: O1_LAW,
      history: { constructed: "rename onto a different server is refused" },
      corrupt: corruptStep(last, (obs) => ({
        ...obs,
        ok: true,
        errorName: null,
      })),
    },
    {
      name: "removeOpenCodeServer on a missing file reports no boolean",
      law: O1_LAW,
      history: {
        constructed:
          "removeOpenCodeServer on a missing file, then on the written file",
      },
      corrupt: corruptStep(first, (obs) => ({ ...obs, removed: null })),
    },
  ],
});

const O2_LAW = "O2 OpenCode list matches installed servers";

oracleProperty({
  id: "O2 OpenCode list matches installed servers across V1 and V2",
  owns: [
    "src/opencode-config.ts#listOpenCodeServers",
    "src/opencode-config.ts#relocateOpenCodeServer",
  ],
  law: {
    statement:
      "After every upsertServer, removeServer, or rename (relocateOpenCodeServer) on a valid V1, V2, or mixed OpenCode config, listInstalledServers({ agents: ['opencode'], cwd }) reports no error and lists the exact installed server names and entries, the native entry when a name exists in both maps.",
    authority: `src/opencode-config.ts#listOpenCodeServers and tests/opencode-config.test.ts. ${DOCS_AUTHORITY} ${DECISION_AUTHORITY}`,
    limits: LIMITS,
  },
  histories: {
    arbitrary: grammar,
    ...RUNS,
    states: ALL_STATES,
    measured: Object.values(MEASURED),
    constructed: CONSTRUCTED,
  },
  resolve,
  model,
  reached,
  driver: makeDriver(true),
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const obs = stepObservations(trace);
    for (const [i, exp] of expected.steps.entries()) {
      const rec = obs[i];
      if (!rec) {
        return violation(
          `step ${i} missing`,
          "expected step observation was not recorded",
          O2_LAW,
          { actual: obs.length, expected: expected.steps.length },
        );
      }
      const diff = differs(
        `step ${i} list`,
        O2_LAW,
        { entries: rec.listedEntries, errored: Boolean(rec.listError) },
        { entries: exp.listed, errored: false },
        "listed OpenCode servers do not match model",
      );
      if (diff) return diff;
    }
    return pass;
  },
  calibrations: [
    {
      name: "listed names drop 'servers' in V1",
      law: O2_LAW,
      history: { constructed: "V1 layout with server literally named servers" },
      corrupt: corruptStep(first, (obs) => ({
        ...obs,
        listedEntries: (obs.listedEntries ?? []).filter(
          ([name]) => name !== "servers",
        ),
      })),
    },
    {
      name: "listed server URL mutated while name unchanged",
      law: O2_LAW,
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: corruptStep(first, (obs) => ({
        ...obs,
        listedEntries: (obs.listedEntries ?? []).map(
          ([name, entry]): NamedEntry =>
            name === "keep"
              ? [name, { type: "remote", url: "https://wrong.example/mcp" }]
              : [name, entry],
        ),
      })),
    },
    {
      name: "V2 entry unexpectedly contains legacy enabled field",
      law: O2_LAW,
      history: {
        constructed: "V2 layout with JSONC comment, upsert and remove",
      },
      corrupt: corruptStep(first, (obs) => ({
        ...obs,
        listedEntries: (obs.listedEntries ?? []).map(
          ([name, entry]): NamedEntry =>
            name === "neon"
              ? [name, { ...entry, enabled: true }]
              : [name, entry],
        ),
      })),
    },
    {
      name: "name in both maps lists the hidden V1 entry",
      law: O2_LAW,
      history: {
        constructed: "rename of a name in both maps deletes the hidden V1 copy",
      },
      corrupt: corruptStep(first, (obs) => ({
        ...obs,
        listedEntries: (obs.listedEntries ?? []).map(
          ([name, entry]): NamedEntry =>
            name === "github"
              ? [
                  name,
                  {
                    type: "remote",
                    url: "https://github-legacy.example/mcp",
                    enabled: true,
                  },
                ]
              : [name, entry],
        ),
      })),
    },
  ],
});

// O3: Malformed JSONC refusal
interface BadHistory {
  readonly op: "upsert" | "remove";
  readonly body: string;
}

const BAD_V1 = '{ "mcp": { "broken": } }';
const BAD_NATIVE =
  '{ "mcp": { "servers": { "keep": { "type": "remote", "url": https://keep.example/mcp } } } }';
const BAD_BODIES = [
  BAD_V1,
  "not json at all",
  '{"mcp": [1, 2',
  BAD_NATIVE,
  '{\n  "mcp": {\n    "keep": { "type": "remote", "url": "https://keep.example/mcp" },\n    "servers": {\n      "neon": { "type": "remote"\n',
  '// settings\n{ "mcp": { "timeout": 5000, "servers": {} } } }',
  "}",
  "/* unclosed",
  `\uFEFF${BAD_V1}`,
] as const;

const BAD_STATES = {
  upsertBad: "refused upsert on invalid JSONC",
  removeBad: "refused remove on invalid JSONC",
  nativeBad: "refused write on invalid JSONC inside mcp.servers",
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
      body: fc.constantFrom(...BAD_BODIES),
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
        build: (): BadHistory => ({ op: "upsert", body: BAD_V1 }),
      },
      {
        name: "remove on malformed opencode.jsonc",
        enters: [BAD_STATES.removeBad],
        build: (): BadHistory => ({ op: "remove", body: BAD_V1 }),
      },
      {
        name: "upsert on opencode.jsonc broken inside mcp.servers",
        enters: [BAD_STATES.upsertBad, BAD_STATES.nativeBad],
        build: (): BadHistory => ({ op: "upsert", body: BAD_NATIVE }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({ bytes: h.body }),
  reached: (h) => [
    h.op === "upsert" ? BAD_STATES.upsertBad : BAD_STATES.removeBad,
    ...(h.body === BAD_NATIVE ? [BAD_STATES.nativeBad] : []),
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
type SettingValue = "string" | "number" | "null" | "array" | "object";

interface O4History {
  readonly mode: O4Mode;
  readonly keyName: string;
  readonly bomLayout: Layout;
  readonly bomName: Name;
  readonly settingValue: SettingValue;
  readonly removeTarget: "setting" | "keep";
}

const SETTING_VALUES: Readonly<Record<SettingValue, unknown>> = {
  string: "hello",
  number: 5,
  null: null,
  array: ["a", "b"],
  object: { description: "hello" },
};

const O4_STATES = {
  bomRoundtrip: "UTF-8 BOM opencode.jsonc round-trips through upsert and list",
  bomNative: "UTF-8 BOM opencode.jsonc with mcp.servers round-trips",
  nonServerProtected:
    "removeServer leaves non-server setting under mcp.servers untouched",
  shadowedLegacyProtected:
    "removeServer leaves non-server setting and shadowed legacy entry untouched",
  siblingRemoved:
    "removeServer of another server keeps the non-server setting under mcp.servers",
} as const;

const O4_LAW = "O4 OpenCode BOM and non-server setting protection";

function o4Text(plan: O4History): string {
  if (plan.mode === "bom-roundtrip") {
    const keep = `"keep": { "type": "remote", "url": "https://keep.example/mcp" }`;
    const legacy = `"legacy": { "type": "remote", "url": "https://legacy.example/mcp", "enabled": true }`;
    const mcp =
      plan.bomLayout === "v1"
        ? `{\n    ${keep}\n  }`
        : plan.bomLayout === "v2"
          ? `{\n    "servers": {\n      ${keep}\n    }\n  }`
          : `{\n    ${legacy},\n    "servers": {\n      ${keep}\n    }\n  }`;
    return `\uFEFF// settings\n{\n  "mcp": ${mcp}\n}\n`;
  }
  const legacyLine =
    plan.mode === "non-server-shadowing-legacy"
      ? `    "${plan.keyName}": { "type": "remote", "url": "https://legacy.example/mcp" },\n`
      : "";
  return `{\n  "mcp": {\n${legacyLine}    "servers": {\n      "${plan.keyName}": ${JSON.stringify(SETTING_VALUES[plan.settingValue])},\n      "keep": { "type": "remote", "url": "https://keep.example/mcp" }\n    }\n  }\n}\n`;
}

// Names listed in each BOM start file; the upserted name joins them.
function bomStartNames(layout: Layout): Array<string> {
  return layout === "mixed" ? ["keep", "legacy"] : ["keep"];
}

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
    limits:
      'Project installs only. upsertServer onto a non-server key under mcp.servers (such as "note": "hello") overwrites it with the server entry while removeServer refuses to remove that key; no history upserts the key. A boolean enabled or disabled key under mcp.servers (like a string url, a command, or type local/remote) makes isOpenCodeServerEntry accept the mcp.servers object itself, so classifyOpenCodeDocument reads the file as V1 with one server named servers and hides every native entry; setting keys are note, label, and meta, and setting values are strings, numbers, null, arrays, and objects without server fields.',
  },
  histories: {
    arbitrary: fc.record<O4History>({
      mode: fc.constantFrom(
        "bom-roundtrip",
        "non-server-setting",
        "non-server-shadowing-legacy",
      ),
      keyName: fc.constantFrom("note", "label", "meta"),
      bomLayout: fc.constantFrom(
        "v1" as const,
        "v2" as const,
        "mixed" as const,
      ),
      bomName: fc.constantFrom(...NAMES),
      settingValue: fc.constantFrom(
        "string" as const,
        "number" as const,
        "null" as const,
        "array" as const,
        "object" as const,
      ),
      removeTarget: fc.constantFrom("setting" as const, "keep" as const),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    bases: 5,
    states: Object.values(O4_STATES),
    measured: [],
    constructed: [
      {
        name: "UTF-8 BOM opencode.jsonc upserts and lists cleanly",
        enters: [O4_STATES.bomRoundtrip],
        build: (base): O4History => ({
          ...base,
          mode: "bom-roundtrip",
          bomLayout: "v1",
          bomName: "neon",
        }),
      },
      {
        name: "UTF-8 BOM mixed opencode.jsonc upserts and lists cleanly",
        enters: [O4_STATES.bomRoundtrip, O4_STATES.bomNative],
        build: (base): O4History => ({
          ...base,
          mode: "bom-roundtrip",
          bomLayout: "mixed",
          bomName: "servers",
        }),
      },
      {
        name: "removeServer leaves non-server setting under mcp.servers untouched",
        enters: [O4_STATES.nonServerProtected],
        build: (base): O4History => ({
          ...base,
          mode: "non-server-setting",
          keyName: "note",
          removeTarget: "setting",
        }),
      },
      {
        name: "removeServer leaves non-server setting shadowing legacy entry untouched",
        enters: [O4_STATES.shadowedLegacyProtected],
        build: (base): O4History => ({
          ...base,
          mode: "non-server-shadowing-legacy",
          keyName: "note",
          removeTarget: "setting",
        }),
      },
      {
        name: "removeServer of keep leaves the non-server setting in place",
        enters: [O4_STATES.siblingRemoved],
        build: (base): O4History => ({
          ...base,
          mode: "non-server-shadowing-legacy",
          removeTarget: "keep",
        }),
      },
    ],
  },
  resolve: (h) => h,
  // A BOM file lists its servers plus the upserted one, and removing that one
  // lists the start servers again. Under mcp.servers only keep is a server:
  // removing the setting's key removes nothing and leaves the bytes alone;
  // removing keep leaves the setting and any shadowed V1 entry as they were.
  model: (h) => {
    if (h.mode === "bom-roundtrip") {
      const start = bomStartNames(h.bomLayout);
      return {
        ok: true,
        listHasError: false,
        listedNames: [...new Set([...start, h.bomName])].sort(),
        removed: true,
        listedAfter: start.filter((n) => n !== h.bomName),
      };
    }
    const value = SETTING_VALUES[h.settingValue];
    const shadow =
      h.mode === "non-server-shadowing-legacy"
        ? { type: "remote", url: "https://legacy.example/mcp" }
        : null;
    return h.removeTarget === "setting"
      ? {
          ok: true,
          listHasError: false,
          listedNames: ["keep"],
          removed: false,
          bytesUnchanged: true,
        }
      : {
          ok: true,
          listHasError: false,
          listedNames: ["keep"],
          removed: true,
          listedAfter: [],
          setting: value,
          shadow,
        };
  },
  reached: (h) => {
    if (h.mode === "bom-roundtrip") {
      return [
        O4_STATES.bomRoundtrip,
        ...(h.bomLayout === "v1" ? [] : [O4_STATES.bomNative]),
      ];
    }
    if (h.removeTarget === "keep") return [O4_STATES.siblingRemoved];
    return [
      h.mode === "non-server-setting"
        ? O4_STATES.nonServerProtected
        : O4_STATES.shadowedLegacyProtected,
    ];
  },
  driver: async (plan, observe) => {
    const cwd = mkdtempSync(join(tmpdir(), "add-mcp-oc-o4-"));
    const listNames = async () => {
      const listed = await listInstalledServers({
        agents: ["opencode"],
        cwd,
      });
      return {
        error: Boolean(listed[0]?.error),
        names: (listed[0]?.servers ?? []).map((s) => s.serverName).sort(),
      };
    };
    try {
      const path = join(cwd, "opencode.jsonc");
      const content = o4Text(plan);
      writeFileSync(path, content);
      if (plan.mode === "bom-roundtrip") {
        const up = upsertServer(
          "opencode",
          plan.bomName,
          { type: "http", url: "https://added.example/mcp" },
          { local: true, cwd },
        );
        const listed = await listNames();
        const rm = removeServer("opencode", plan.bomName, { local: true, cwd });
        const after = await listNames();
        observe("o4", {
          ok: up.success && rm.success,
          listHasError: listed.error || after.error,
          listedNames: listed.names,
          removed: rm.removed,
          listedAfter: after.names,
        });
        return;
      }
      const listed = await listNames();
      const target = plan.removeTarget === "setting" ? plan.keyName : "keep";
      const rm = removeServer("opencode", target, { local: true, cwd });
      if (plan.removeTarget === "setting") {
        observe("o4", {
          ok: rm.success,
          listHasError: listed.error,
          listedNames: listed.names,
          removed: rm.removed,
          bytesUnchanged: readFileSync(path, "utf-8") === content,
        });
        return;
      }
      const after = await listNames();
      const mcp = asRecord(
        asRecord(jsonc.parse(readFileSync(path, "utf-8")))?.mcp,
      );
      const shadow = mcp && plan.keyName in mcp ? mcp[plan.keyName] : null;
      const nativeMap = asRecord(mcp?.servers);
      observe("o4", {
        ok: rm.success,
        listHasError: listed.error || after.error,
        listedNames: listed.names,
        removed: rm.removed,
        listedAfter: after.names,
        setting:
          nativeMap && plan.keyName in nativeMap
            ? nativeMap[plan.keyName]
            : "missing",
        shadow,
      });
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
        O4_LAW,
        actual,
        expected,
        "OpenCode BOM or non-server setting invariant failed",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "removeServer deletes non-server setting under mcp.servers",
      law: O4_LAW,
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
    {
      name: "removeServer of keep drops the shadowed V1 entry",
      law: O4_LAW,
      history: {
        constructed:
          "removeServer of keep leaves the non-server setting in place",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "o4"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  shadow: null,
                },
              }
            : o,
        ),
    },
  ],
});
