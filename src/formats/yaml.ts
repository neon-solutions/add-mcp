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
  Schema,
  type DocumentOptions,
  type Pair,
  type ParseOptions,
  type ScalarTag,
  type SchemaOptions,
  type Tags,
  type YAMLMap,
} from "yaml";
import type { ConfigFile } from "../types.js";
import { configKeyPath, getNestedValue } from "./utils.js";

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

/**
 * Plain scalars PyYAML does not load as the string, where yaml's YAML 1.1
 * schema reads a string: `=` (the value type, which PyYAML's safe loader
 * refuses), timestamps that yaml's pattern misses (`10:00:00.`, a zone such as
 * `-35:00`), and text with a tab, which PyYAML's scanner refuses inside a
 * plain scalar. A new string that matches is written quoted, and reading one
 * still gives the string.
 */
const PYYAML_NON_STRING: ScalarTag = {
  tag: "!pyyaml-non-string",
  default: true,
  test: /^(?:=|[0-9]{4}-[0-9][0-9]?-[0-9][0-9]?(?:[Tt]|[ \t]+)[0-9][0-9]?:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9][0-9]?(?::[0-9]{2})?))?)$|\t/,
  resolve: (source) => source,
};

function isTag(tag: Tags[number], name: string): tag is ScalarTag {
  return typeof tag === "object" && tag.tag === name;
}

/**
 * Characters yaml writes raw, even inside double quotes. PyYAML's reader
 * refuses DEL, the C1 controls, U+FFFE, and U+FFFF anywhere in a file, and
 * reads U+0085, U+2028, and U+2029 as line breaks; YAML 1.2 does not allow
 * the non-printable ones raw either.
 */
const RAW_IN_YAML_OUTPUT = /[\x7f-\x9f\u2028\u2029\ufffe\uffff]/g;

/** A string holding one of those characters is written as a JSON string with `\u` escapes, which both YAML versions read back. */
function escapeRawCharacters(tags: Tags): Tags {
  return tags.map((tag) => {
    if (!isTag(tag, "tag:yaml.org,2002:str") || !tag.stringify) return tag;
    const { stringify } = tag;
    return {
      ...tag,
      stringify(item, ...rest) {
        const json = JSON.stringify(item.value);
        const escaped = json.replace(
          RAW_IN_YAML_OUTPUT,
          (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
        );
        return escaped === json ? stringify(item, ...rest) : escaped;
      },
    };
  });
}

/**
 * yaml's merge tag claims the string `<<`, which would write a new `<<` value
 * or key as a bare merge key, which PyYAML refuses and readYamlConfig refuses
 * in Goose files. add-mcp renders only plain config data, so the merge tag
 * claims no rendered value; parsing finds merge keys by the tag's test.
 */
function mergeKeysOnly(tags: Tags): Tags {
  return tags.map((tag) =>
    isTag(tag, "tag:yaml.org,2002:merge")
      ? { ...tag, identify: () => false }
      : tag,
  );
}

function matchPyYamlTags(tags: Tags): Tags {
  return [
    ...mergeKeysOnly(escapeRawCharacters(tags)).map((tag) =>
      isTag(tag, "tag:yaml.org,2002:int") && tag.format === "TIME"
        ? { ...tag, test: PYYAML_SEXAGESIMAL_INT }
        : tag,
    ),
    PYYAML_NON_STRING,
  ];
}

/**
 * `merge: true` would append yaml's own merge tag after `customTags`, so the
 * YAML 1.2 tags add it themselves; the YAML 1.1 schema already has it.
 */
const YAML_MERGE_TAG = new Schema({ merge: true }).tags.filter((tag) =>
  isTag(tag, "tag:yaml.org,2002:merge"),
);

function yamlOptions(
  version: YamlVersion,
): DocumentOptions & ParseOptions & SchemaOptions {
  return version === "1.1"
    ? { version, customTags: matchPyYamlTags }
    : {
        version,
        customTags: (tags) =>
          mergeKeysOnly(escapeRawCharacters([...tags, ...YAML_MERGE_TAG])),
      };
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
  const keyPath = configKeyPath(configKey);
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

/** The line holding the server map's key, with any empty value (`{}`, `~`, `null`) removed. */
function serversKeyLine(
  doc: Document,
  source: string,
  configKey: string,
): { start: number; end: number; indent: number; line: string } {
  const keyPath = configKeyPath(configKey);
  const parent = (
    keyPath.length > 1 ? doc.getIn(keyPath.slice(0, -1), true) : doc.contents
  ) as YAMLMap;
  const pair = parent.items.find(
    (item) =>
      isScalar(item.key) && item.key.value === keyPath[keyPath.length - 1],
  )!;
  const keyRange = (pair.key as { range: [number, number, number] }).range;
  const start = lineStart(source, keyRange[0]);
  const end = lineEnd(source, keyRange[2]);
  const line = source
    .slice(start, end)
    .replace(
      /:[ \t]*(?:\{[ \t]*\}|~|null|Null|NULL)?[ \t]*(#[^\r\n]*)?(?:\r?\n)?$/,
      (_match, comment?: string) =>
        comment
          ? `: ${comment}${lineEnding(source)}`
          : `:${lineEnding(source)}`,
    );
  return { start, end, indent: keyRange[0] - start, line };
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
    const nested = configKeyPath(configKey).reduceRight<
      Record<string, unknown>
    >((inner, key) => ({ [key]: inner }), {
      [name]: entry,
    });
    return withTrailingNewline(source, eol) + render(nested, version, eol, 0);
  }

  if (servers === null || servers.items.length === 0) {
    const key = serversKeyLine(doc, source, configKey);
    return (
      source.slice(0, key.start) +
      key.line +
      render({ [name]: entry }, version, eol, key.indent + 2) +
      source.slice(key.end)
    );
  }

  const first = servers.items[0]!.key as { range: [number, number, number] };
  const indent = first.range[0] - lineStart(source, first.range[0]);
  const unit = indent - serversKeyLine(doc, source, configKey).indent;
  const snippet = render({ [name]: entry }, version, eol, indent, unit);
  const existing = servers.items.find(
    (pair) => isScalar(pair.key) && pair.key.value === name,
  );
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
  configKey: string,
  expected: Record<string, unknown>,
  version: YamlVersion,
): void {
  const after = parseYamlValue(updated, filePath, version);
  const servers = getNestedValue(after ?? {}, configKey);
  if (!isDeepStrictEqual(servers, expected)) {
    throw new Error(
      `add-mcp could not edit ${filePath} safely. The file was not changed.`,
    );
  }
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
  const pair = servers?.items.find(
    (item) => isScalar(item.key) && item.key.value === serverName,
  );
  if (!servers || !pair) {
    return;
  }

  const [start, end] = pairSpan(source, pair);
  let updated = source.slice(0, start) + source.slice(end);
  if (servers.items.length === 1) {
    const key = serversKeyLine(doc, source, configKey);
    updated =
      source.slice(0, key.start) +
      key.line.replace(
        /:( #[^\r\n]*)?\r?\n$/,
        (_match, comment = "") => `: {}${comment}${lineEnding(source)}`,
      ) +
      source.slice(key.end, start) +
      source.slice(end);
  }
  const expected = {
    ...(toJSValue(filePath, () => servers.toJS(doc)) as Record<
      string,
      unknown
    >),
  };
  delete expected[serverName];
  verifyEdit(updated, filePath, configKey, expected, version);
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
  const before = getNestedValue(
    parseYamlValue(original, filePath, version) ?? {},
    configKey,
  );
  const expected: Record<string, unknown> = {
    ...(before && typeof before === "object" ? before : {}),
  };

  let updated = original;
  const incoming = getNestedValue(config, configKey) as ConfigFile;
  for (const [name, entry] of Object.entries(incoming)) {
    updated = upsertServer(updated, filePath, configKey, name, entry, version);
    expected[name] = entry;
  }

  verifyEdit(updated, filePath, configKey, expected, version);
  writeFileSync(filePath, updated);
}
