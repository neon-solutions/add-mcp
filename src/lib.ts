import { existsSync } from "fs";
import type { AgentType, McpServerConfig } from "./types.js";
import { agents, isMcpServerEntry } from "./agents.js";
import {
  getConfigPath,
  getConfigKey,
  installServerForAgent,
  rewriteCopilotCliConfig,
  type InstallOptions,
  type InstallResult,
} from "./installer.js";
import {
  readConfig,
  removeServerFromConfig,
  getNestedValue,
} from "./formats/index.js";
import { removeOpenCodeServer } from "./opencode-config.js";

export {
  agents,
  detectProjectAgents,
  detectGlobalAgents,
  getAgentTypes,
} from "./agents.js";

export { type InstallOptions, type InstallResult } from "./installer.js";

export { type OptionalField } from "./schema.js";

export {
  listInstalledServers,
  type AgentServers,
  type InstalledServer,
} from "./reader.js";

export {
  auditInstalledServers,
  type AuditConfigFinding,
  type AuditInstalledOptions,
  type AuditInstalledResult,
} from "./audit.js";

export type { AgentType, AgentConfig, McpServerConfig } from "./types.js";

// AgentType plus any string; validated at runtime. The `string & {}` keeps
// TypeScript autocomplete on AgentType literals without widening to `string`.
export type AgentInput = AgentType | (string & {});

function isKnownAgent(agentType: string): agentType is AgentType {
  return Object.prototype.hasOwnProperty.call(agents, agentType);
}

function validate(agentType: AgentInput, local?: boolean): string | null {
  if (!isKnownAgent(agentType)) {
    return `Unknown agent type: ${String(agentType)}`;
  }
  if (local && !agents[agentType].localConfigPath) {
    return `${agentType} does not support project-level config`;
  }
  return null;
}

export function upsertServer(
  agentType: AgentInput,
  serverName: string,
  serverConfig: McpServerConfig,
  options: InstallOptions = {},
): InstallResult {
  const error = validate(agentType, options.local);
  if (error) return { success: false, path: "", error };
  return installServerForAgent(
    serverName,
    serverConfig,
    agentType as AgentType,
    options,
  );
}

export interface RemoveServerResult {
  success: boolean;
  path: string;
  removed: boolean;
  error?: string;
}

function hasServer(
  agentType: AgentType,
  serversObj: unknown,
  serverName: string,
): boolean {
  return (
    !!serversObj &&
    typeof serversObj === "object" &&
    !Array.isArray(serversObj) &&
    Object.prototype.hasOwnProperty.call(serversObj, serverName) &&
    isMcpServerEntry(
      agentType,
      (serversObj as Record<string, unknown>)[serverName],
    )
  );
}

function doRemove(
  agentType: AgentType,
  serverName: string,
  options: InstallOptions,
  configPath: string,
): RemoveServerResult {
  const agent = agents[agentType];

  if (!existsSync(configPath)) {
    return { success: true, path: configPath, removed: false };
  }

  if (agentType === "opencode") {
    const removed = removeOpenCodeServer(configPath, serverName);
    return { success: true, path: configPath, removed };
  }

  const configKey = getConfigKey(agent, options);
  const fullConfig = readConfig(configPath, agent.format);
  if (
    !hasServer(agentType, getNestedValue(fullConfig, configKey), serverName)
  ) {
    return { success: true, path: configPath, removed: false };
  }

  removeServerFromConfig(configPath, agent.format, configKey, serverName);
  rewriteCopilotCliConfig(agentType, configPath);
  return { success: true, path: configPath, removed: true };
}

export function removeServer(
  agentType: AgentInput,
  serverName: string,
  options: InstallOptions = {},
): RemoveServerResult {
  const error = validate(agentType, options.local);
  if (error) return { success: false, path: "", removed: false, error };
  const known = agentType as AgentType;
  let configPath = "";
  try {
    configPath = getConfigPath(agents[known], options);
    return doRemove(known, serverName, options, configPath);
  } catch (e) {
    return {
      success: false,
      path: configPath,
      removed: false,
      error: e instanceof Error ? e.message : "Unknown error",
    };
  }
}
