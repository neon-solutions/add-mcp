import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { dirname } from "path";
import * as TOML from "smol-toml";
import type { ConfigFile } from "../types.js";
import { configKeyPath, deepMerge, dropReplacedServers } from "./utils.js";

export function readTomlConfig(filePath: string): ConfigFile {
  if (!existsSync(filePath)) {
    return {};
  }

  const content = readFileSync(filePath, "utf-8");
  // Integers past 2^53 stay BigInt, so they are written back unchanged.
  const parsed = TOML.parse(content, { integersAsBigInt: "asNeeded" });

  return toPlainTable(parsed);
}

/**
 * smol-toml builds tables without a prototype. Callers, including SDK users
 * reading `listInstalledServers` results, get ordinary objects. Keys are
 * defined rather than assigned, so a table key such as `__proto__` stays data.
 */
function toPlainTable(table: TOML.TomlTable): ConfigFile {
  const plain: ConfigFile = {};
  for (const [key, value] of Object.entries(table)) {
    Object.defineProperty(plain, key, {
      value: toPlainValue(value),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return plain;
}

function toPlainValue(value: TOML.TomlValue): unknown {
  if (Array.isArray(value)) return value.map(toPlainValue);
  if (
    value !== null &&
    typeof value === "object" &&
    Object.getPrototypeOf(value) === null
  ) {
    return toPlainTable(value as TOML.TomlTable);
  }
  return value;
}

export function removeTomlConfigKey(
  filePath: string,
  configKey: string,
  serverName: string,
): void {
  if (!existsSync(filePath)) {
    return;
  }

  const existing = readTomlConfig(filePath);
  const keys = configKeyPath(configKey);
  let current: unknown = existing;
  for (const key of keys) {
    if (current && typeof current === "object" && key in current) {
      current = (current as ConfigFile)[key];
    } else {
      return;
    }
  }

  if (current && typeof current === "object" && serverName in current) {
    delete (current as ConfigFile)[serverName];
  }

  const content = TOML.stringify(existing);
  writeFileSync(filePath, content);
}

export function writeTomlConfig(
  filePath: string,
  config: ConfigFile,
  configKey: string,
): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }

  let existingConfig: ConfigFile = {};
  if (existsSync(filePath)) {
    existingConfig = readTomlConfig(filePath);
  }

  dropReplacedServers(existingConfig, config, configKey);
  const mergedConfig = deepMerge(existingConfig, config);
  const content = TOML.stringify(mergedConfig);

  writeFileSync(filePath, content);
}
