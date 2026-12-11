import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import * as jsonc from "jsonc-parser";
import type { ConfigFile } from "../types.js";
import {
  deepMerge,
  dropReplacedServers,
  getNestedValue,
  configKeyPath,
  ROOT_CONFIG_KEY,
  isBareServerMap,
  isConfigObject,
} from "./utils.js";

function detectIndent(text: string): {
  tabSize: number;
  insertSpaces: boolean;
} {
  let result: { tabSize: number; insertSpaces: boolean } | null = null;

  jsonc.visit(text, {
    onObjectProperty: (
      _property,
      offset,
      _length,
      startLine,
      startCharacter,
    ) => {
      if (result === null && startLine > 0 && startCharacter > 0) {
        const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
        const whitespace = text.slice(lineStart, offset);
        result = {
          tabSize: startCharacter,
          insertSpaces: !whitespace.includes("\t"),
        };
      }
    },
  });

  return result || { tabSize: 2, insertSpaces: true };
}

/** A file with a syntax error or a top level that is not an object is refused. */
export function readJsonConfig(filePath: string): ConfigFile {
  if (!existsSync(filePath)) {
    return {};
  }

  return parseJsonConfig(filePath, readFileSync(filePath, "utf-8"), "");
}

export interface WriteJsonConfigOptions {
  /**
   * The file is one GitHub Copilot CLI reads. Copilot CLI ignores root keys once
   * mcpServers exists, so a bare root server map is folded into mcpServers
   * before that wrapper is written, or those servers vanish.
   */
  foldBareServerMap?: boolean;
}

function position(content: string, offset: number): string {
  const lines = content.slice(0, offset).split("\n");
  return `line ${lines.length}, column ${(lines.at(-1) ?? "").length + 1}`;
}

// jsonc-parser reads a UTF-8 byte order mark as an invalid symbol; editors
// that save one still read the file as JSON.
export const withoutBom = (content: string) => content.replace(/^\uFEFF/, "");

/** Empty and comment-only files are an empty config. */
function parseJsonConfig(
  filePath: string,
  rawContent: string,
  note: string,
): ConfigFile {
  const content = withoutBom(rawContent);
  const errors: jsonc.ParseError[] = [];
  const parsed: unknown = jsonc.parse(content, errors, {
    allowTrailingComma: true,
  });
  // stripComments drops an unclosed block comment, so an empty result alone
  // does not make the file empty; the parse must report only the missing value.
  if (
    parsed === undefined &&
    jsonc.stripComments(content).trim() === "" &&
    errors.every((error) => error.error === jsonc.ParseErrorCode.ValueExpected)
  ) {
    return {};
  }
  const [first] = errors;
  if (first) {
    throw new Error(
      `${filePath} is not valid JSON: ${jsonc.printParseErrorCode(first.error)} at ${position(content, first.offset)}.${note}`,
    );
  }
  if (!isConfigObject(parsed)) {
    throw new Error(
      `${filePath} does not hold a JSON object at the top level.${note}`,
    );
  }
  return parsed;
}

/** jsonc.modify also refuses a non-object parent, but its error names neither the file nor the key. */
function refuseNonObjectParents(
  filePath: string,
  config: ConfigFile,
  configKey: string,
): void {
  const path = configKeyPath(configKey);
  let value: unknown = config;
  for (const [index, segment] of path.slice(0, -1).entries()) {
    value = isConfigObject(value) ? value[segment] : undefined;
    if (value !== undefined && !isConfigObject(value)) {
      throw new Error(
        `${filePath} holds a value that is not an object at "${path.slice(0, index + 1).join(".")}", where add-mcp writes MCP servers. add-mcp left the file unchanged.`,
      );
    }
  }
}

/** An edit would keep a broken file broken, or replace a non-object one. */
function parseForEdit(filePath: string, content: string): ConfigFile {
  return parseJsonConfig(
    filePath,
    content,
    " add-mcp left the file unchanged.",
  );
}

function parses(content: string): boolean {
  const errors: jsonc.ParseError[] = [];
  jsonc.parse(withoutBom(content), errors, { allowTrailingComma: true });
  return errors.length === 0;
}

function writeChecked(filePath: string, content: string): void {
  if (!parses(content)) {
    throw new Error(
      `add-mcp could not edit ${filePath} without breaking its JSON. The file is unchanged.`,
    );
  }
  writeFileSync(filePath, content);
}

function repeatsAKey(
  content: string,
  path: string[],
  names: string[],
): boolean {
  const root = jsonc.parseTree(content);
  const map = root && jsonc.findNodeAtLocation(root, path);
  const keys = (map?.children ?? []).map(
    (property) => property.children?.[0]?.value,
  );
  return names.some((name) => keys.filter((key) => key === name).length > 1);
}

/** Preserves comments and formatting when possible */
export function writeJsonConfig(
  filePath: string,
  config: ConfigFile,
  configKey: string,
  options: WriteJsonConfigOptions = {},
): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  let bom = "";
  let originalContent = "";
  let existingConfig: ConfigFile = {};

  if (existsSync(filePath)) {
    const rawContent = readFileSync(filePath, "utf-8");
    existingConfig = parseForEdit(filePath, rawContent);
    refuseNonObjectParents(filePath, existingConfig, configKey);
    bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
    originalContent = withoutBom(rawContent);
  }

  const replaceDocument =
    options.foldBareServerMap === true &&
    configKey !== ROOT_CONFIG_KEY &&
    isBareServerMap(existingConfig);
  if (replaceDocument) {
    existingConfig = { mcpServers: { ...existingConfig } };
  }

  const incoming = getNestedValue(config, configKey);
  if (!isConfigObject(incoming)) {
    throw new Error(
      `writeJsonConfig: config has no server map at "${configKey}"`,
    );
  }
  const existingServers = getNestedValue(existingConfig, configKey);
  dropReplacedServers(existingConfig, config, configKey);
  const mergedConfig = deepMerge(existingConfig, config);

  if (originalContent) {
    const formattingOptions = detectIndent(originalContent);
    const edit = (content: string, path: string[], value: unknown) =>
      jsonc.applyEdits(
        content,
        jsonc.modify(content, path, value, { formattingOptions }),
      );
    let updatedContent: string;
    if (replaceDocument) {
      updatedContent = edit(originalContent, [], mergedConfig);
    } else if (
      (existingServers === undefined || isConfigObject(existingServers)) &&
      !repeatsAKey(
        originalContent,
        configKeyPath(configKey),
        Object.keys(incoming),
      )
    ) {
      // Set each server at its own path, so the rest of the server map,
      // comments included, keeps its text.
      updatedContent = originalContent;
      for (const [name, entry] of Object.entries(incoming)) {
        updatedContent = edit(
          updatedContent,
          [...configKeyPath(configKey), name],
          entry,
        );
      }
    } else {
      // A server map that is not an object holds nothing to keep. One that
      // repeats a name is rewritten too: jsonc.modify edits the first copy,
      // and agents read the last.
      updatedContent = edit(
        originalContent,
        configKeyPath(configKey),
        getNestedValue(mergedConfig, configKey),
      );
    }
    writeChecked(filePath, `${bom}${updatedContent}`);
    return;
  }

  writeFileSync(filePath, `${bom}${JSON.stringify(mergedConfig, null, 2)}`);
}

/** Copilot CLI rejects JSONC. Rewrite the file as strict JSON after a Copilot write. */
export function rewriteJsoncAsJson(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  // Copilot CLI reads the file with JSON.parse, which rejects a byte order mark.
  const parsed: unknown = jsonc.parse(
    withoutBom(readFileSync(filePath, "utf-8")),
  );
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return;
  }
  writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
}

export function removeJsonConfigKey(
  filePath: string,
  configKey: string,
  serverName: string,
): void {
  if (!existsSync(filePath)) {
    return;
  }

  const rawContent = readFileSync(filePath, "utf-8");
  const parsed = parseForEdit(filePath, rawContent);
  const bom = rawContent.startsWith("\uFEFF") ? "\uFEFF" : "";
  const originalContent = withoutBom(rawContent);
  const serversPath = configKeyPath(configKey);
  const formattingOptions = detectIndent(originalContent);
  const remove = (path: string[], value: unknown) =>
    jsonc.applyEdits(
      originalContent,
      jsonc.modify(originalContent, path, value, { formattingOptions }),
    );

  const servers = getNestedValue(parsed, configKey);
  if (
    !isConfigObject(servers) ||
    !Object.prototype.hasOwnProperty.call(servers, serverName)
  ) {
    return;
  }
  if (repeatsAKey(originalContent, serversPath, [serverName])) {
    // jsonc.modify removes only the first copy, and agents read the last.
    const rest = Object.fromEntries(
      Object.entries(servers).filter(([name]) => name !== serverName),
    );
    writeChecked(filePath, `${bom}${remove(serversPath, rest)}`);
    return;
  }
  let updatedContent = remove([...serversPath, serverName], undefined);
  // jsonc-parser leaves "{ , }" when it removes the only entry of a map with a
  // trailing comma; an empty map is what that remove means.
  if (!parses(updatedContent) && Object.keys(servers).length === 1) {
    updatedContent = remove(serversPath, {});
  }
  writeChecked(filePath, `${bom}${updatedContent}`);
}

export function setNestedValue(
  obj: ConfigFile,
  path: string,
  value: unknown,
): void {
  if (path === ROOT_CONFIG_KEY) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return;
    }
    for (const key of Object.keys(obj)) {
      delete obj[key];
    }
    Object.assign(obj, value);
    return;
  }

  const keys = configKeyPath(path);
  const lastKey = keys.pop();

  if (!lastKey) return;

  let current = obj;
  for (const key of keys) {
    if (!current[key] || typeof current[key] !== "object") {
      current[key] = {};
    }
    current = current[key] as ConfigFile;
  }

  current[lastKey] = value;
}
