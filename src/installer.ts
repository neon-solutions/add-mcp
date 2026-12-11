import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { join, dirname, isAbsolute, relative, sep } from "path";
import type {
  AgentType,
  AgentConfig,
  McpServerConfig,
  ParsedSource,
  TransportType,
} from "./types.js";
import {
  agents,
  githubCopilotCliProjectConfigKey,
  isMcpServerEntry,
} from "./agents.js";
import {
  readConfig,
  writeConfig,
  buildConfigWithKey,
  getNestedValue,
  rewriteJsoncAsJson,
} from "./formats/index.js";
import { looksLikePath } from "./source-parser.js";
import { resolveOpenCodeUpsertKey } from "./opencode-config.js";
import {
  applyFieldSupport,
  invalidBearerTokenEnvMessage,
  isBearerTokenEnvName,
  isPrototypeMemberName,
  prototypeServerNameMessage,
  type OptionalField,
} from "./schema.js";

const home = homedir();

export interface InstallOptions {
  /** Install to local (project-level) config instead of global */
  local?: boolean;
  /** Current working directory for local installs */
  cwd?: string;
}

export interface InstallServerOptions {
  /** Per-agent routing map (local vs global) */
  routing?: Map<AgentType, "local" | "global">;
  /** Current working directory for local installs */
  cwd?: string;
}

export interface InstallResult {
  success: boolean;
  path: string;
  error?: string;
  /**
   * Optional fields that were requested but dropped because the target agent
   * does not support them. Empty/undefined when nothing was dropped.
   */
  droppedFields?: OptionalField[];
  /**
   * Additional files written beyond the main config (e.g. a Claude Code
   * permissions settings file for auto-approval). Surfaced so the CLI can
   * report them and include them in `--gitignore`.
   */
  extraPaths?: string[];
}

export interface BuildServerConfigOptions {
  /** Transport type for remote servers (default: http) */
  transport?: TransportType;
  /** HTTP headers for remote servers */
  headers?: Record<string, string>;
  /** Environment variables for local stdio servers */
  env?: Record<string, string>;
  /** Extra command arguments for local stdio servers */
  args?: string[];
  /** Request timeout in milliseconds for remote servers */
  timeout?: number;
  /** OAuth scopes to request for remote servers */
  oauthScopes?: string[];
  /**
   * Tools to auto-approve for agents that support it. An empty array means
   * "all tools". Applies to remote and local servers alike.
   */
  autoApproveTools?: string[];
  bearerTokenEnv?: string;
}

export interface UpdateGitignoreOptions {
  /** Current working directory where .gitignore lives */
  cwd?: string;
}

export interface UpdateGitignoreResult {
  path: string;
  added: string[];
}

export function buildServerConfig(
  parsed: ParsedSource,
  options: BuildServerConfigOptions = {},
): McpServerConfig {
  if (parsed.type === "remote") {
    const config: McpServerConfig = {
      type: options.transport ?? "http",
      url: parsed.value,
    };

    if (options.headers && Object.keys(options.headers).length > 0) {
      config.headers = options.headers;
    }

    if (typeof options.timeout === "number") {
      config.timeout = options.timeout;
    }

    if (options.oauthScopes && options.oauthScopes.length > 0) {
      config.oauthScopes = options.oauthScopes;
    }

    if (options.autoApproveTools) {
      config.autoApproveTools = options.autoApproveTools;
    }

    if (typeof options.bearerTokenEnv === "string") {
      const name = options.bearerTokenEnv.trim();
      if (name.length > 0) {
        config.bearerTokenEnv = name;
      }
    }

    return config;
  }

  if (parsed.type === "command") {
    let command: string;
    let parsedArgs: string[];

    if (looksLikePath(parsed.value)) {
      // Path-like targets (e.g. "/Applications/My App/bin/server") are kept
      // intact as a single executable path. Spaces inside the path are not
      // treated as argument separators. Use --args to pass arguments.
      command = parsed.value;
      parsedArgs = [];
    } else {
      const parts = parsed.value.split(/\s+/);
      command = parts[0]!;
      parsedArgs = parts.slice(1);
    }

    const args = [...parsedArgs, ...(options.args ?? [])];
    const config: McpServerConfig = {
      command,
      args,
    };

    if (options.env && Object.keys(options.env).length > 0) {
      config.env = options.env;
    }

    if (options.autoApproveTools) {
      config.autoApproveTools = options.autoApproveTools;
    }

    return config;
  }

  const config: McpServerConfig = {
    command: "npx",
    args: ["-y", parsed.value, ...(options.args ?? [])],
  };

  if (options.env && Object.keys(options.env).length > 0) {
    config.env = options.env;
  }

  if (options.autoApproveTools) {
    config.autoApproveTools = options.autoApproveTools;
  }

  return config;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!existsSync(filePath)) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf-8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${filePath}: ${reason}`);
  }
  if (!isJsonObject(parsed)) {
    throw new Error(`${filePath} must contain a JSON object`);
  }
  return parsed;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function writeJsonObject(
  filePath: string,
  value: Record<string, unknown>,
): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf-8");
}

function addUniqueStrings(existing: unknown, additions: string[]): string[] {
  const values = Array.isArray(existing)
    ? existing.filter((value): value is string => typeof value === "string")
    : [];
  for (const addition of additions) {
    if (!values.includes(addition)) {
      values.push(addition);
    }
  }
  return values;
}

/**
 * Claude Code permission allow rules for auto-approval. An empty `tools` list
 * means "all tools from this server" (`mcp__<server>`); otherwise each tool is
 * its own fully-qualified rule (`mcp__<server>__<tool>`).
 *
 * Note: the all-tools form (`mcp__<server>`) is the documented Claude Code
 * format, but there is a known Claude Code bug where non-fully-qualified MCP
 * rules may still prompt at runtime (anthropics/claude-code#34739). Per-tool
 * rules are the reliable path; we still emit the documented all-tools rule for
 * `--auto-approve` without specific tools.
 */
function claudeAutoApproveRules(serverName: string, tools: string[]): string[] {
  if (tools.length === 0) {
    return [`mcp__${serverName}`];
  }
  return tools.map((tool) => `mcp__${serverName}__${tool}`);
}

function getClaudeCodeSettingsPath(options: InstallOptions = {}): string {
  const local = Boolean(options.local);
  const cwd = options.cwd || process.cwd();
  // Local installs use the personal, git-ignored settings.local.json so a
  // contributor's auto-approval choices aren't committed for the whole team.
  return local
    ? join(cwd, ".claude", "settings.local.json")
    : join(home, ".claude", "settings.json");
}

/**
 * Build the Claude Code settings with the auto-approval rules added, without
 * writing them. Throws when the existing settings can't be merged safely, so
 * the caller can refuse before touching the MCP config.
 */
function buildClaudeCodeAutoApprovalSettings(
  settingsPath: string,
  serverName: string,
  tools: string[],
): Record<string, unknown> {
  const settings = readJsonObject(settingsPath);
  const permissions =
    settings.permissions === undefined ? {} : settings.permissions;
  if (!isJsonObject(permissions)) {
    throw new Error(`${settingsPath}: "permissions" must be a JSON object`);
  }
  if (permissions.allow !== undefined && !Array.isArray(permissions.allow)) {
    throw new Error(`${settingsPath}: "permissions.allow" must be an array`);
  }

  permissions.allow = addUniqueStrings(
    permissions.allow,
    claudeAutoApproveRules(serverName, tools),
  );
  settings.permissions = permissions;
  return settings;
}

function gooseNonMcpExtensionError(
  configPath: string,
  configKey: string,
  serverName: string,
): string | null {
  const existing = getNestedValue(
    readConfig(configPath, agents.goose.format),
    configKey,
  );
  const entry =
    isJsonObject(existing) &&
    Object.prototype.hasOwnProperty.call(existing, serverName)
      ? existing[serverName]
      : undefined;
  if (entry === undefined || isMcpServerEntry("goose", entry)) {
    return null;
  }
  return `Goose already has a built-in extension named "${serverName}". Choose a different server name with --name.`;
}

export function updateGitignoreWithPaths(
  paths: string[],
  options: UpdateGitignoreOptions = {},
): UpdateGitignoreResult {
  const cwd = options.cwd || process.cwd();
  const gitignorePath = join(cwd, ".gitignore");
  const existingContent = existsSync(gitignorePath)
    ? readFileSync(gitignorePath, "utf-8")
    : "";

  const existingEntries = new Set(
    existingContent
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  );

  const entriesToAdd: string[] = [];

  for (const filePath of paths) {
    const relativePath = isAbsolute(filePath)
      ? relative(cwd, filePath)
      : filePath;
    if (
      !relativePath ||
      relativePath.startsWith("..") ||
      isAbsolute(relativePath)
    ) {
      continue;
    }

    const normalizedPath = relativePath.split(sep).join("/");
    const cleanPath = normalizedPath.startsWith("./")
      ? normalizedPath.slice(2)
      : normalizedPath;

    if (
      !cleanPath ||
      cleanPath === ".gitignore" ||
      existingEntries.has(cleanPath)
    ) {
      continue;
    }

    existingEntries.add(cleanPath);
    entriesToAdd.push(cleanPath);
  }

  if (entriesToAdd.length > 0) {
    let nextContent = existingContent;
    if (nextContent.length > 0 && !nextContent.endsWith("\n")) {
      nextContent += "\n";
    }
    nextContent += `${entriesToAdd.join("\n")}\n`;
    writeFileSync(gitignorePath, nextContent, "utf-8");
  }

  return {
    path: gitignorePath,
    added: entriesToAdd,
  };
}

export function getConfigPath(
  agent: AgentConfig,
  options: InstallOptions = {},
): string {
  const local = Boolean(options.local);
  const cwd = options.cwd || process.cwd();

  if (agent.resolveConfigPath) {
    return agent.resolveConfigPath(agent, { local, cwd });
  }

  if (local && agent.localConfigPath) {
    return join(cwd, agent.localConfigPath);
  }

  return agent.configPath;
}

export function getConfigKey(
  agent: AgentConfig,
  options: InstallOptions = {},
): string {
  if (options.local && agent.name === "github-copilot-cli") {
    return githubCopilotCliProjectConfigKey(getConfigPath(agent, options));
  }
  if (options.local && agent.localConfigKey) {
    return agent.localConfigKey;
  }

  return agent.configKey;
}

export function rewriteCopilotCliConfig(
  agentType: AgentType,
  configPath: string,
): void {
  if (agentType === "github-copilot-cli") {
    rewriteJsoncAsJson(configPath);
  }
}

export function claudeCopilotGithubShadowError(cwd: string): string | null {
  if (existsSync(join(cwd, ".mcp.json"))) {
    return null;
  }
  if (!existsSync(join(cwd, ".github", "mcp.json"))) {
    return null;
  }
  return "No changes made for Claude Code or GitHub Copilot CLI. Merge the servers from `.github/mcp.json` into `.mcp.json` under `mcpServers`, resolve duplicate names, then rerun this command.";
}

function copilotClaudeGithubLayoutError(
  agentTypes: AgentType[],
  options: InstallServerOptions = {},
): string | null {
  const cwd = options.cwd || process.cwd();
  const copilotLocal = options.routing?.get("github-copilot-cli") === "local";
  const claudeLocal = options.routing?.get("claude-code") === "local";
  if (
    !agentTypes.includes("github-copilot-cli") ||
    !agentTypes.includes("claude-code") ||
    !copilotLocal ||
    !claudeLocal
  ) {
    return null;
  }
  return claudeCopilotGithubShadowError(cwd);
}

export function installServerForAgent(
  serverName: string,
  serverConfig: McpServerConfig,
  agentType: AgentType,
  options: InstallOptions = {},
): InstallResult {
  const agent = agents[agentType];
  let configPath = "";

  try {
    configPath = getConfigPath(agent, options);
    if (isPrototypeMemberName(serverName)) {
      return {
        success: false,
        path: configPath,
        error: prototypeServerNameMessage(serverName),
      };
    }
    if (typeof serverConfig.bearerTokenEnv === "string") {
      const name = serverConfig.bearerTokenEnv.trim();
      if (!isBearerTokenEnvName(name)) {
        return {
          success: false,
          path: configPath,
          error: invalidBearerTokenEnvMessage(serverConfig.bearerTokenEnv),
        };
      }
    }

    // Strip optional fields the agent can't represent, then transform the
    // gated config into the agent's native schema. Because every transform
    // builds a fresh object with only known keys, unsupported fields can never
    // leak into the written config.
    // Agent detection treats an empty config directory as a global install,
    // so validation must run before creating it.
    const { config: gatedConfig, dropped } = applyFieldSupport(
      serverConfig,
      agent.supportedFields,
    );

    // OpenCode V1 and V2 share one agent. Resolve the write key from the
    // file first so the transform can omit V1 `enabled` on native writes.
    const configKey =
      agentType === "opencode"
        ? resolveOpenCodeUpsertKey(configPath, serverName)
        : getConfigKey(agent, options);

    const transformedConfig = agent.transformConfig(serverName, gatedConfig, {
      local: Boolean(options.local),
      configKey,
    });

    if (options.local && agentType === "claude-code") {
      const layoutError = claudeCopilotGithubShadowError(
        options.cwd || process.cwd(),
      );
      if (layoutError) {
        return {
          success: false,
          path: configPath,
          error: layoutError,
        };
      }
    }

    if (agentType === "goose") {
      const gooseError = gooseNonMcpExtensionError(
        configPath,
        configKey,
        serverName,
      );
      if (gooseError) {
        return { success: false, path: configPath, error: gooseError };
      }
    }

    // Claude Code expresses auto-approval as permission rules in a separate
    // settings file. Read and validate it before writing the MCP config so a
    // settings file we can't merge leaves both files unchanged.
    let claudeSettings:
      | { path: string; settings: Record<string, unknown> }
      | undefined;
    if (agentType === "claude-code" && gatedConfig.autoApproveTools) {
      const settingsPath = getClaudeCodeSettingsPath(options);
      try {
        claudeSettings = {
          path: settingsPath,
          settings: buildClaudeCodeAutoApprovalSettings(
            settingsPath,
            serverName,
            gatedConfig.autoApproveTools,
          ),
        };
      } catch (error) {
        return {
          success: false,
          path: settingsPath,
          error: error instanceof Error ? error.message : "Unknown error",
        };
      }
    }

    const dir = dirname(configPath);
    const createdFile = !existsSync(configPath);
    if (!existsSync(dir)) {
      // OpenClaw creates each missing directory 0700.
      mkdirSync(dir, {
        recursive: true,
        ...(agentType === "openclaw" && { mode: 0o700 }),
      });
    }

    const config = buildConfigWithKey(configKey, serverName, transformedConfig);

    writeConfig(configPath, config, agent.format, configKey, {
      // Claude Code shares the project .mcp.json with Copilot CLI.
      foldBareServerMap:
        configPath === getConfigPath(agents["github-copilot-cli"], options),
    });
    rewriteCopilotCliConfig(agentType, configPath);

    // Match fx's private profile permissions because --env may contain secrets.
    if (agentType === "fx") {
      chmodSync(dirname(configPath), 0o700);
      chmodSync(configPath, 0o600);
    }

    // OpenClaw's config path can be any file, so only a file add-mcp created
    // gets OpenClaw's 0600.
    if (agentType === "openclaw" && createdFile) {
      chmodSync(configPath, 0o600);
    }

    const extraPaths: string[] = [];
    if (claudeSettings) {
      writeJsonObject(claudeSettings.path, claudeSettings.settings);
      extraPaths.push(claudeSettings.path);
    }

    return {
      success: true,
      path: configPath,
      ...(dropped.length > 0 ? { droppedFields: dropped } : {}),
      ...(extraPaths.length > 0 ? { extraPaths } : {}),
    };
  } catch (error) {
    return {
      success: false,
      path: configPath,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

export function installServer(
  serverName: string,
  serverConfig: McpServerConfig,
  agentTypes: AgentType[],
  options: InstallServerOptions = {},
): Map<AgentType, InstallResult> {
  const results = new Map<AgentType, InstallResult>();
  const layoutError = copilotClaudeGithubLayoutError(agentTypes, options);

  for (const agentType of agentTypes) {
    if (
      layoutError &&
      (agentType === "github-copilot-cli" || agentType === "claude-code")
    ) {
      results.set(agentType, {
        success: false,
        path: "",
        error: layoutError,
      });
      continue;
    }

    const routing = options.routing?.get(agentType);
    const installOptions: InstallOptions = {
      local: routing === "local",
      cwd: options.cwd,
    };

    const result = installServerForAgent(
      serverName,
      serverConfig,
      agentType,
      installOptions,
    );
    results.set(agentType, result);
  }

  return results;
}
