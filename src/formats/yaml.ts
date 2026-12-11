import { isDeepStrictEqual } from "util";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import {
  Document,
  isAlias,
  isMap,
  isScalar,
  LineCounter,
  parseDocument,
  type DocumentOptions,
  type Pair,
  type ParseOptions,
  type ScalarTag,
  type SchemaOptions,
  type Tags,
  YAMLMap,
} from "yaml";
import type { ConfigFile } from "../types.js";
import { getNestedValue } from "./utils.js";

/**
 * The YAML version the agent's parser uses, so new strings it would read as
 * another type (such as `on` or `2026-10-23` in YAML 1.1) are written quoted.
 */
export type YamlVersion = "1.1" | "1.2";

/**
 * PyYAML reads `1:20` as 80 but `0:20` as a string, while yaml's YAML 1.1
 * schema reads both as numbers. Match PyYAML so `1:20` is quoted when written
 * as a new string.
 */
const PYYAML_SEXAGESIMAL_INT = /^[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+$/;

function isSexagesimalIntTag(tag: Tags[number]): tag is ScalarTag {
  return (
    typeof tag === "object" &&
    !tag.collection &&
    tag.tag === "tag:yaml.org,2002:int" &&
    tag.format === "TIME"
  );
}

function matchPyYamlTags(tags: Tags): Tags {
  return tags.map((tag) =>
    isSexagesimalIntTag(tag) ? { ...tag, test: PYYAML_SEXAGESIMAL_INT } : tag,
  );
}

function yamlOptions(
  version: YamlVersion,
): DocumentOptions & ParseOptions & SchemaOptions {
  return version === "1.1"
    ? { version, merge: true, customTags: matchPyYamlTags }
    : { version, merge: true };
}

/**
 * Agent config files often hold credentials, and yaml's error messages,
 * excerpts, and warnings can quote them. Errors here name only the file, the
 * position, and yaml's error code, and warnings are not printed.
 */
function parseYaml(
  source: string,
  filePath: string,
  version: YamlVersion,
): Document {
  const lineCounter = new LineCounter();
  const doc: Document = parseDocument(source, {
    ...yamlOptions(version),
    prettyErrors: false,
    logLevel: "error",
    lineCounter,
  });
  const [error] = doc.errors;
  if (error) {
    const { line, col } = lineCounter.linePos(error.pos[0]);
    throw new Error(
      `Invalid YAML in ${filePath} at line ${line}, column ${col} (${error.code}).`,
    );
  }
  return doc;
}

/** yaml throws `ReferenceError` naming the alias when one does not resolve. */
function toJSValue(filePath: string, convert: () => unknown): unknown {
  try {
    return convert();
  } catch (error) {
    const reason =
      error instanceof ReferenceError
        ? "an alias could not be resolved"
        : "it could not be converted to a value";
    throw new Error(`Invalid YAML in ${filePath}: ${reason}.`);
  }
}

function parseYamlValue(
  source: string,
  filePath: string,
  version: YamlVersion,
): ConfigFile | null {
  const doc = parseYaml(source, filePath, version);
  return toJSValue(filePath, () => doc.toJS()) as ConfigFile | null;
}

export function readYamlConfig(
  filePath: string,
  version: YamlVersion,
): ConfigFile {
  if (!existsSync(filePath)) {
    return {};
  }

  return (
    parseYamlValue(readFileSync(filePath, "utf-8"), filePath, version) || {}
  );
}

function parseSource(
  source: string,
  filePath: string,
  version: YamlVersion,
): Document {
  const doc = parseYaml(source, filePath, version);
  if (doc.contents !== null && !isMap(doc.contents)) {
    throw new Error(`${filePath} is not a YAML map.`);
  }
  return doc;
}

function isAliasOrMerge(node: unknown): boolean {
  return (
    isAlias(node) ||
    (isMap(node) &&
      node.items.some(
        (pair) =>
          isScalar(pair.key) &&
          typeof pair.key.value === "symbol" &&
          pair.key.value.description === "<<",
      ))
  );
}

/**
 * Only the target server's lines are rewritten. A server map reached through
 * an alias or merge, or written in flow style, cannot be edited that way.
 */
function getServersNode(
  doc: Document,
  filePath: string,
  configKey: string,
): YAMLMap | null | undefined {
  const keyPath = configKey.split(".");
  const path = [
    doc.contents,
    ...keyPath.map((_, i) => doc.getIn(keyPath.slice(0, i + 1), true)),
  ];
  const servers = path[path.length - 1];
  if (path.some(isAliasOrMerge)) {
    throw new Error(
      `${configKey} in ${filePath} uses a YAML alias or merge key, which add-mcp does not edit. Change it by hand.`,
    );
  }
  if (servers === undefined || (isScalar(servers) && servers.value === null)) {
    return doc.hasIn(keyPath) ? null : undefined;
  }
  if (!isMap(servers)) {
    throw new Error(`${configKey} in ${filePath} is not a YAML map.`);
  }
  if (servers.flow && servers.items.length > 0) {
    throw new Error(
      `${configKey} in ${filePath} is a flow-style map, which add-mcp does not edit. Change it by hand.`,
    );
  }
  return servers;
}

/**
 * The server entry named `name`. A YAML 1.1 parser reads an unquoted `on:` key
 * as `true`, so a key read as the name (`"on":`, or `on:` for `true`, what
 * `list` reports) wins, and a key only written as the name (`on:`) matches
 * when no key reads as it.
 */
function findServer(servers: YAMLMap, name: string): Pair | undefined {
  return (
    servers.items.find(
      (pair) => isScalar(pair.key) && String(pair.key.value) === name,
    ) ??
    servers.items.find((pair) => isScalar(pair.key) && pair.key.source === name)
  );
}

/** The servers as the agent reads them, without the entries named in `names`. */
function serversWithout(
  doc: Document,
  filePath: string,
  servers: YAMLMap | null | undefined,
  names: string[],
): Record<string, unknown> {
  // Refuse a file the agent cannot read, even when only a dropped entry is broken.
  toJSValue(filePath, () => doc.toJS());
  if (!servers) {
    return {};
  }
  const rest = new YAMLMap(doc.schema);
  const dropped = names.map((name) => findServer(servers, name));
  rest.items = servers.items.filter((pair) => !dropped.includes(pair));
  return { ...(toJSValue(filePath, () => rest.toJS(doc)) as object) };
}

function lineStart(source: string, offset: number): number {
  return source.lastIndexOf("\n", offset - 1) + 1;
}

function lineEnd(source: string, offset: number): number {
  if (offset > 0 && source[offset - 1] === "\n") {
    return offset;
  }
  const newline = source.indexOf("\n", offset);
  return newline === -1 ? source.length : newline + 1;
}

/** The source span of one `name: value` entry, from its key's line through its value's last line. */
function pairSpan(source: string, pair: Pair): [number, number] {
  const key = pair.key as { range: [number, number, number] };
  const value = pair.value as { range?: [number, number, number] } | null;
  const end = value?.range ? value.range[2] : key.range[2];
  return [lineStart(source, key.range[0]), lineEnd(source, end)];
}

/** New lines follow the file's own line endings. */
function lineEnding(source: string): string {
  return source.includes("\r\n") ? "\r\n" : "\n";
}

function render(
  value: Record<string, unknown>,
  version: YamlVersion,
  eol: string,
  indent: number,
  unit = 2,
): string {
  const text = new Document(value, yamlOptions(version)).toString({
    lineWidth: 0,
    indent: unit,
  });
  const pad = " ".repeat(indent);
  return text.replace(/^(?=.)/gm, pad).replace(/\n/g, eol);
}

function withTrailingNewline(source: string, eol: string): string {
  return source === "" || source.endsWith("\n") ? source : source + eol;
}

/**
 * The line holding the server map's key, with any empty value (`{}`, `~`,
 * `null`) removed. An empty value written on a later line is removed too, and
 * the comment lines before it are kept in `line`, so new entries go below them.
 */
function serversKeyLine(
  doc: Document,
  source: string,
  filePath: string,
  configKey: string,
): { start: number; end: number; indent: number; line: string } {
  const keyPath = configKey.split(".");
  const parent = (
    keyPath.length > 1 ? doc.getIn(keyPath.slice(0, -1), true) : doc.contents
  ) as YAMLMap;
  const pair = parent.items.find(
    (item) =>
      isScalar(item.key) && item.key.value === keyPath[keyPath.length - 1],
  )!;
  const keyRange = (pair.key as { range: [number, number, number] }).range;
  const start = lineStart(source, keyRange[0]);
  const keyEnd = lineEnd(source, keyRange[2]);
  const line = source
    .slice(start, keyEnd)
    .replace(
      /:[ \t]*(?:\{[ \t]*\}|~|null|Null|NULL)?[ \t]*(#[^\r\n]*)?(?:\r?\n)?$/,
      (_match, comment?: string) =>
        comment
          ? `: ${comment}${lineEnding(source)}`
          : `:${lineEnding(source)}`,
    );
  const indent = keyRange[0] - start;
  const value = pair.value;
  const empty =
    (isMap(value) && value.items.length === 0) ||
    (isScalar(value) && value.value === null);
  if (!empty || !value.range || value.range[0] === value.range[1]) {
    return { start, end: keyEnd, indent, line };
  }
  // Replacing `{}` or `~` would drop its anchor or tag (`&x {}`) or, kept, let
  // an alias of the anchor read the new servers too.
  if (value.anchor || value.tag) {
    throw new Error(
      `${configKey} in ${filePath} uses a YAML anchor or tag, which add-mcp does not edit. Change it by hand.`,
    );
  }
  const [valueStart, valueEnd] = value.range;
  if (valueStart < keyEnd) {
    return { start, end: keyEnd, indent, line };
  }
  const valueLineStart = lineStart(source, valueStart);
  const end = lineEnd(source, valueEnd);
  const valueLine =
    source.slice(valueLineStart, valueStart) +
    source.slice(valueEnd, end).trimStart();
  return {
    start,
    end,
    indent,
    line:
      line +
      source.slice(keyEnd, valueLineStart) +
      (valueLine.trim() === "" ? "" : valueLine),
  };
}

function upsertServer(
  source: string,
  filePath: string,
  configKey: string,
  name: string,
  entry: unknown,
  version: YamlVersion,
): string {
  const doc = parseSource(source, filePath, version);
  const servers = getServersNode(doc, filePath, configKey);
  const eol = lineEnding(source);

  if (servers === undefined) {
    const nested = configKey
      .split(".")
      .reduceRight<
        Record<string, unknown>
      >((inner, key) => ({ [key]: inner }), {
        [name]: entry,
      });
    const at =
      doc.directives?.docEnd && doc.range
        ? lineStart(source, doc.range[2] - 1)
        : source.length;
    return (
      withTrailingNewline(source.slice(0, at), eol) +
      render(nested, version, eol, 0) +
      source.slice(at)
    );
  }

  if (servers === null || servers.items.length === 0) {
    const key = serversKeyLine(doc, source, filePath, configKey);
    return (
      source.slice(0, key.start) +
      key.line +
      render({ [name]: entry }, version, eol, key.indent + 2) +
      source.slice(key.end)
    );
  }

  const first = servers.items[0]!.key as { range: [number, number, number] };
  const indent = first.range[0] - lineStart(source, first.range[0]);
  const unit = indent - serversKeyLine(doc, source, filePath, configKey).indent;
  const snippet = render({ [name]: entry }, version, eol, indent, unit);
  const existing = findServer(servers, name);
  if (existing) {
    const [start, end] = pairSpan(source, existing);
    return source.slice(0, start) + snippet + source.slice(end);
  }

  const [, end] = pairSpan(source, servers.items[servers.items.length - 1]!);
  return (
    withTrailingNewline(source.slice(0, end), eol) + snippet + source.slice(end)
  );
}

/** Re-reads the edited text so a wrong edit fails here instead of reaching the agent. */
function verifyEdit(
  updated: string,
  filePath: string,
  keyPath: string[],
  expected: Record<string, unknown>,
  version: YamlVersion,
): void {
  const after = parseYamlValue(updated, filePath, version);
  const servers = getNestedValue(after ?? {}, keyPath.join("."));
  if (!isDeepStrictEqual(servers, expected)) {
    throw new Error(
      `add-mcp could not edit ${filePath} safely. The file was not changed.`,
    );
  }
}

/**
 * The end of the last comment line indented deeper than the server map's key
 * at the start of `text`, or 0 when there is none. Those comments belonged to
 * the map, so an emptied map is written as `{}` below them.
 */
function indentedCommentsEnd(text: string, keyIndent: number): number {
  let offset = 0;
  let commentsEnd = 0;
  for (const line of text.split(/(?<=\n)/)) {
    const content = line.trimStart();
    if (content.startsWith("#") && line.length - content.length > keyIndent) {
      commentsEnd = offset + line.length;
    } else if (content.trim() !== "") {
      break;
    }
    offset += line.length;
  }
  return commentsEnd;
}

export function removeYamlConfigKey(
  filePath: string,
  configKey: string,
  serverName: string,
  version: YamlVersion,
): void {
  if (!existsSync(filePath)) {
    return;
  }

  const source = readFileSync(filePath, "utf-8");
  const doc = parseSource(source, filePath, version);
  const servers = getServersNode(doc, filePath, configKey);
  const pair = servers && findServer(servers, serverName);
  if (!servers || !pair) {
    return;
  }

  const [start, end] = pairSpan(source, pair);
  let updated = source.slice(0, start) + source.slice(end);
  if (servers.items.length === 1) {
    const key = serversKeyLine(doc, source, filePath, configKey);
    const rest = source.slice(key.end, start) + source.slice(end);
    const commentsEnd = indentedCommentsEnd(rest, key.indent);
    const eol = lineEnding(source);
    updated =
      commentsEnd > 0
        ? source.slice(0, key.end) +
          rest.slice(0, commentsEnd) +
          " ".repeat(
            (pair.key as { range: [number, number, number] }).range[0] - start,
          ) +
          "{}" +
          eol +
          rest.slice(commentsEnd)
        : source.slice(0, key.start) +
          key.line.replace(
            /:( #[^\r\n]*)?\r?\n$/,
            (_match, comment = "") => `: {}${comment}${eol}`,
          ) +
          rest;
  }
  const expected = serversWithout(doc, filePath, servers, [serverName]);
  verifyEdit(updated, filePath, configKey.split("."), expected, version);
  writeFileSync(filePath, updated);
}

export function writeYamlConfig(
  filePath: string,
  config: ConfigFile,
  configKey: string,
  version: YamlVersion,
): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  const original = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";
  const keyPath = configKey.split(".");
  const incoming = getNestedValue(config, configKey) as ConfigFile;
  const doc = parseSource(original, filePath, version);
  const expected = serversWithout(
    doc,
    filePath,
    getServersNode(doc, filePath, configKey),
    Object.keys(incoming),
  );

  let updated = original;
  for (const [name, entry] of Object.entries(incoming)) {
    updated = upsertServer(updated, filePath, configKey, name, entry, version);
    expected[name] = entry;
  }

  verifyEdit(updated, filePath, keyPath, expected, version);
  writeFileSync(filePath, updated);
}
