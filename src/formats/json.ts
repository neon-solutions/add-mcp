import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import * as jsonc from "jsonc-parser";
import type { ConfigFile } from "../types.js";
import {
  deepMerge,
  dropReplacedServers,
  getNestedValue,
  jsoncPath,
  ROOT_CONFIG_KEY,
  isBareServerMap,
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

export function readJsonConfig(filePath: string): ConfigFile {
  if (!existsSync(filePath)) {
    return {};
  }

  const content = readFileSync(filePath, "utf-8");
  const parsed = jsonc.parse(content);
  return parsed as ConfigFile;
}

export interface WriteJsonConfigOptions {
  /**
   * The file is one GitHub Copilot CLI reads. Copilot CLI ignores root keys once
   * mcpServers exists, so a bare root server map is folded into mcpServers
   * before that wrapper is written, or those servers vanish.
   */
  foldBareServerMap?: boolean;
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

  let originalContent = "";
  let existingConfig: ConfigFile = {};

  if (existsSync(filePath)) {
    originalContent = readFileSync(filePath, "utf-8");
    // jsonc.parse returns undefined for empty and comment-only files.
    const parsed: unknown = jsonc.parse(originalContent);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      existingConfig = parsed as ConfigFile;
    }
  }

  const replaceDocument =
    options.foldBareServerMap === true &&
    configKey !== ROOT_CONFIG_KEY &&
    isBareServerMap(existingConfig);
  if (replaceDocument) {
    existingConfig = { mcpServers: { ...existingConfig } };
  }

  dropReplacedServers(existingConfig, config, configKey);
  const mergedConfig = deepMerge(existingConfig, config);

  if (originalContent) {
    try {
      const configKeyPath = replaceDocument ? [] : jsoncPath(configKey);
      const newValue = replaceDocument
        ? mergedConfig
        : getNestedValue(mergedConfig, configKey);
      const edits = jsonc.modify(originalContent, configKeyPath, newValue, {
        formattingOptions: detectIndent(originalContent),
      });
      const updatedContent = jsonc.applyEdits(originalContent, edits);
      writeFileSync(filePath, updatedContent);
      return;
    } catch {
      // jsonc-parser failed, fall back to JSON.stringify
    }
  }

  writeFileSync(filePath, JSON.stringify(mergedConfig, null, 2));
}

/** Copilot CLI rejects JSONC. Rewrite the file as strict JSON after a Copilot write. */
export function rewriteJsoncAsJson(filePath: string): void {
  if (!existsSync(filePath)) {
    return;
  }
  const parsed: unknown = jsonc.parse(readFileSync(filePath, "utf-8"));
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

  const originalContent = readFileSync(filePath, "utf-8");
  const configKeyPath = jsoncPath(configKey);

  try {
    const edits = jsonc.modify(
      originalContent,
      [...configKeyPath, serverName],
      undefined,
      { formattingOptions: detectIndent(originalContent) },
    );
    const updatedContent = jsonc.applyEdits(originalContent, edits);
    writeFileSync(filePath, updatedContent);
    return;
  } catch {
    // jsonc-parser failed, fall back to manual removal
  }

  const parsed = jsonc.parse(originalContent) as ConfigFile;
  const servers = getNestedValue(parsed, configKey);
  if (servers && typeof servers === "object" && serverName in servers) {
    delete (servers as ConfigFile)[serverName];
  }
  writeFileSync(filePath, JSON.stringify(parsed, null, 2));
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

  const keys = path.split(".");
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
