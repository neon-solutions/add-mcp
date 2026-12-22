import * as p from "@clack/prompts";
import { homedir } from "os";
import { basename, dirname, join, resolve } from "path";
import { existsSync, readFileSync } from "fs";
import * as jsonc from "jsonc-parser";
import type { AgentConfig, AgentType, McpServerConfig } from "./types.js";
import { getLastSelectedAgents, saveSelectedAgents } from "./config.js";
import { resolvedBearerTokenEnv } from "./schema.js";
import { isBareServerMap } from "./formats/utils.js";
import { withoutBom } from "./formats/json.js";
import { OPENCODE_NATIVE_CONFIG_KEY } from "./opencode-config.js";

const home = homedir();
const defaultGrokHome = join(home, ".grok");

function getGrokHome(): string {
  return process.env.GROK_HOME || defaultGrokHome;
}

/** Copilot CLI reads `$COPILOT_HOME`, defaulting to `~/.copilot`. It ignores `XDG_CONFIG_HOME`. */
const copilotHome = process.env.COPILOT_HOME || join(home, ".copilot");

function getKimiCodeHome(): string {
  return process.env.KIMI_CODE_HOME || join(home, ".kimi-code");
}

/** The JetBrains IDE plugin always reads `~/.junie`; only Junie CLI honors `JUNIE_HOME`. */
function getJunieHome(): string {
  return process.env.JUNIE_HOME || join(home, ".junie");
}

/** Hermes expands `~` and environment references in `HERMES_HOME` before using it. */
function expandHermesHome(raw: string): string {
  const expanded = raw.replace(
    /\$(\w+)|\$\{(\w+)\}|%(\w+)%/g,
    (match, bare?: string, braced?: string, percent?: string) => {
      if (percent && process.platform !== "win32") {
        return match;
      }
      return process.env[bare ?? braced ?? percent ?? ""] ?? match;
    },
  );
  return expanded === "~" || /^~[\\/]/.test(expanded)
    ? join(home, expanded.slice(1))
    : expanded;
}

/** Hermes reads `$HERMES_HOME`, else `~/.hermes` (`%LOCALAPPDATA%\hermes` on Windows). */
function getHermesRoot(): string {
  if (process.env.HERMES_HOME?.trim()) {
    return expandHermesHome(process.env.HERMES_HOME.trim());
  }
  if (process.platform === "win32") {
    return join(
      process.env.LOCALAPPDATA || join(home, "AppData", "Local"),
      "hermes",
    );
  }
  return join(home, ".hermes");
}

/** Hermes stores profiles lowercase and accepts only these names (`PROFILE_ID_RE`). */
const HERMES_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * Unless the root is itself a profile, the `hermes` CLI switches to the
 * profile named in `active_profile`, stored under `profiles/<name>`.
 */
function getHermesHome(): string {
  const root = getHermesRoot();
  const activeProfilePath = join(root, "active_profile");
  if (
    basename(dirname(root)) === "profiles" ||
    !existsSync(activeProfilePath)
  ) {
    return root;
  }
  let activeProfile: string;
  try {
    activeProfile = readFileSync(activeProfilePath, "utf-8").trim();
  } catch (error) {
    throw new Error(
      `Could not read the Hermes profile selection at ${activeProfilePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const profile = activeProfile.toLowerCase();
  if (!profile || profile === "default") {
    return root;
  }
  if (!HERMES_PROFILE_NAME.test(profile)) {
    throw new Error(
      `The Hermes profile selection at ${activeProfilePath} names "${activeProfile}", which is not a valid profile name.`,
    );
  }
  return join(root, "profiles", profile);
}

function openClawEnv(name: string): string | undefined {
  return process.env[name]?.trim() || undefined;
}

/** OpenClaw expands a leading `~` against `base` and resolves relative paths against the cwd. */
function resolveOpenClawPath(raw: string, base: string, cwd: string): string {
  if (raw === "~" || /^~[\\/]/.test(raw)) {
    return join(base, raw.slice(1));
  }
  return resolve(cwd, raw);
}

/** OpenClaw treats `undefined` and `null` as unset home directories. */
function openClawHomeEnv(name: string): string | undefined {
  const value = openClawEnv(name);
  return value === "undefined" || value === "null" ? undefined : value;
}

/**
 * `OPENCLAW_HOME` replaces the OS home, which OpenClaw takes from `HOME`, then
 * `USERPROFILE`. Node's `homedir()` prefers `USERPROFILE` on Windows.
 */
function getOpenClawHome(cwd: string): string {
  const osHome =
    openClawHomeEnv("HOME") ?? openClawHomeEnv("USERPROFILE") ?? home;
  const value = openClawHomeEnv("OPENCLAW_HOME");
  return value ? resolveOpenClawPath(value, osHome, cwd) : osHome;
}

const OPENCLAW_PROFILE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function getOpenClawConfigPath(cwd: string): string {
  const openClawHome = getOpenClawHome(cwd);
  const configPath = openClawEnv("OPENCLAW_CONFIG_PATH");
  if (configPath) {
    return resolveOpenClawPath(configPath, openClawHome, cwd);
  }
  const stateDir = openClawEnv("OPENCLAW_STATE_DIR");
  if (stateDir) {
    return join(
      resolveOpenClawPath(stateDir, openClawHome, cwd),
      "openclaw.json",
    );
  }
  const profile = openClawEnv("OPENCLAW_PROFILE");
  if (!profile || profile.toLowerCase() === "default") {
    return join(openClawHome, ".openclaw", "openclaw.json");
  }
  if (!OPENCLAW_PROFILE_NAME.test(profile)) {
    throw new Error(
      `OPENCLAW_PROFILE "${profile}" is not a valid OpenClaw profile name. Use 1 to 64 letters, digits, "_", or "-", starting with a letter or digit.`,
    );
  }
  return join(openClawHome, `.openclaw-${profile}`, "openclaw.json");
}

function getMastraCodeDir(): string {
  return join(home, ".mastracode");
}

function getPiAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(home, ".pi", "agent");
}

/**
 * Kilo Code resolves its global config through xdg-basedir on every platform,
 * so Windows uses `~/.config/kilo` rather than `%APPDATA%`.
 */
function getKiloConfigDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "kilo");
}

/**
 * Devin reads `$XDG_CONFIG_HOME/devin`, defaulting to `~/.config/devin` on
 * macOS too, and `%APPDATA%\devin` on Windows.
 */
function getDevinConfigDir(): string {
  if (process.platform === "win32") {
    return join(
      process.env.APPDATA || join(home, "AppData", "Roaming"),
      "devin",
    );
  }
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "devin");
}

/** Amp reads `$XDG_CONFIG_HOME/amp`, defaulting to `~/.config/amp` on every platform. */
function getAmpConfigDir(): string {
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "amp");
}

function shortenPath(fullPath: string): string {
  if (fullPath.startsWith(home)) {
    return fullPath.replace(home, "~");
  }
  return fullPath;
}

function getPlatformPaths() {
  const platform = process.platform;

  if (platform === "win32") {
    const appData = process.env.APPDATA || join(home, "AppData", "Roaming");
    return {
      appSupport: appData,
      vscodePath: join(appData, "Code", "User"),
      gooseConfigPath: join(appData, "Block", "goose", "config", "config.yaml"),
    };
  } else if (platform === "darwin") {
    return {
      appSupport: join(home, "Library", "Application Support"),
      vscodePath: join(home, "Library", "Application Support", "Code", "User"),
      gooseConfigPath: join(home, ".config", "goose", "config.yaml"),
    };
  } else {
    // Linux
    const configDir = process.env.XDG_CONFIG_HOME || join(home, ".config");
    return {
      appSupport: configDir,
      vscodePath: join(configDir, "Code", "User"),
      gooseConfigPath: join(configDir, "goose", "config.yaml"),
    };
  }
}

const { appSupport, vscodePath, gooseConfigPath } = getPlatformPaths();
const antigravityConfigPath = join(
  home,
  ".gemini",
  "config",
  "mcp_config.json",
);
const clineCliConfigPath = join(
  process.env.CLINE_DIR || join(home, ".cline"),
  "data",
  "settings",
  "cline_mcp_settings.json",
);
const clineExtensionConfigPath = join(
  vscodePath,
  "globalStorage",
  "saoudrizwan.claude-dev",
  "settings",
  "cline_mcp_settings.json",
);
/**
 * Kilo Code's VS Code extension storage, used for detection only. The
 * `mcp_settings.json` it contains is a legacy location the extension still
 * reads, but new servers belong in the modern `kilo.json`, which the extension
 * and the standalone CLI share.
 */
const kiloVscodeStoragePath = join(
  vscodePath,
  "globalStorage",
  "kilocode.kilo-code",
);
const windsurfConfigPath = join(
  home,
  ".codeium",
  "windsurf",
  "mcp_config.json",
);

/**
 * Build the spec-aligned remote shape shared by clients that consume MCP
 * servers more or less verbatim (`{ type?, url, headers?, timeout? }`). Only
 * keys with meaningful values are emitted so nothing unknown leaks through.
 */
function buildStandardRemote(config: McpServerConfig): Record<string, unknown> {
  const remote: Record<string, unknown> = {};
  if (config.type) remote.type = config.type;
  if (config.url) remote.url = config.url;
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  if (typeof config.timeout === "number") {
    remote.timeout = config.timeout;
  }
  return remote;
}

/** Build the standard local (stdio) shape: `{ command, args, env? }`. */
function buildStandardLocal(config: McpServerConfig): Record<string, unknown> {
  const local: Record<string, unknown> = {
    command: config.command,
    args: config.args || [],
  };
  if (config.env && Object.keys(config.env).length > 0) {
    local.env = config.env;
  }
  return local;
}

/**
 * Default transform for spec-aligned clients (Claude Code, Claude Desktop, VS
 * Code). Builds a fresh object with only known keys, so unsupported optional
 * fields can never leak even though these clients otherwise mirror the schema.
 */
function transformStandardConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  return config.url ? buildStandardRemote(config) : buildStandardLocal(config);
}

/**
 * Gemini CLI mirrors the standard shape but nests OAuth scopes under an
 * `oauth.scopes` array (its documented location for remote auth scopes).
 */
function transformGeminiConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }

  const remote = buildStandardRemote(config);
  if (config.oauthScopes && config.oauthScopes.length > 0) {
    remote.oauth = { scopes: config.oauthScopes };
  }
  return remote;
}

function transformGooseConfig(
  serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const gooseType = config.type === "sse" ? "sse" : "streamable_http";
    return {
      name: serverName,
      description: "",
      type: gooseType,
      uri: config.url,
      headers: config.headers || {},
      enabled: true,
      timeout: 300,
    };
  }

  return {
    name: serverName,
    description: "",
    cmd: config.command,
    args: config.args || [],
    enabled: true,
    envs: config.env || {},
    type: "stdio",
    timeout: 300,
  };
}

function transformZedConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    return {
      source: "custom",
      type: config.type || "http",
      url: config.url,
      headers: config.headers || {},
    };
  }

  return {
    source: "custom",
    command: config.command,
    args: config.args || [],
    env: config.env || {},
  };
}

/**
 * OpenCode's shape: a `local`/`remote` discriminator, the command and its args
 * as a single array, and env under `environment`. Shared with Kilo Code, which
 * forked OpenCode's config schema.
 */
function transformOpenCodeConfig(
  _serverName: string,
  config: McpServerConfig,
  context?: { local?: boolean; configKey?: string },
): Record<string, unknown> {
  // V2 enables a server when `disabled` is omitted. Native writes must not
  // add V1 `enabled`, or a later list/sync round-trip grows V1-only fields.
  const native = context?.configKey === OPENCODE_NATIVE_CONFIG_KEY;

  if (config.url) {
    const remote: Record<string, unknown> = {
      type: "remote",
      url: config.url,
      headers: config.headers,
    };
    if (!native) {
      remote.enabled = true;
    }
    return remote;
  }

  const local: Record<string, unknown> = {
    type: "local",
    command: [config.command, ...(config.args || [])],
    environment: config.env || {},
  };
  if (!native) {
    local.enabled = true;
  }
  return local;
}

/**
 * Kilo Code matches OpenCode's schema and additionally accepts a per-server
 * request `timeout` in milliseconds.
 * See https://kilocode.ai/docs/features/mcp/using-mcp-in-kilo-code.
 */
function transformKiloCodeConfig(
  serverName: string,
  config: McpServerConfig,
): unknown {
  const entry = transformOpenCodeConfig(serverName, config);

  if (typeof config.timeout === "number") {
    entry.timeout = config.timeout;
  }

  return entry;
}

/** Largest value Kimi Code's MCP timeout schema accepts. */
const KIMI_MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * Kimi Code validates its MCP config as a whole and fails closed: one entry it
 * rejects disables every MCP server, including servers defined elsewhere. Drop
 * a timeout that falls outside the schema's bounds rather than risk that.
 */
function kimiToolTimeoutMs(timeout: number | undefined): number | undefined {
  if (typeof timeout !== "number" || !Number.isInteger(timeout)) {
    return undefined;
  }
  if (timeout < 1 || timeout > KIMI_MAX_TIMEOUT_MS) {
    return undefined;
  }
  return timeout;
}

/**
 * Kimi Code stores servers under `mcpServers` with an explicit `transport`
 * discriminator and maps a request timeout to `toolTimeoutMs`.
 * See https://www.kimi.com/code/docs/en/kimi-code-cli/customization/mcp.html.
 */
function transformKimiCodeConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  let entry: Record<string, unknown>;

  if (config.url) {
    entry = {
      transport: config.type === "sse" ? "sse" : "http",
      url: config.url,
    };
    if (config.headers && Object.keys(config.headers).length > 0) {
      entry.headers = config.headers;
    }
  } else {
    entry = {
      transport: "stdio",
      command: config.command,
      args: config.args || [],
    };
    if (config.env && Object.keys(config.env).length > 0) {
      entry.env = config.env;
    }
  }

  const toolTimeoutMs = kimiToolTimeoutMs(config.timeout);
  if (toolTimeoutMs !== undefined) {
    entry.toolTimeoutMs = toolTimeoutMs;
  }

  return entry;
}

/**
 * Apply Codex MCP approval config to a server table. Codex resolves approval
 * per-tool first, then falls back to the server-level default:
 *   - all tools  -> `default_tools_approval_mode = "approve"`
 *   - some tools -> `tools.<name>.approval_mode = "approve"`
 * See https://developers.openai.com/codex/mcp.
 */
function applyCodexApproval(
  target: Record<string, unknown>,
  autoApproveTools: string[] | undefined,
): Record<string, unknown> {
  if (!autoApproveTools) return target;

  if (autoApproveTools.length === 0) {
    target.default_tools_approval_mode = "approve";
    return target;
  }

  target.tools = Object.fromEntries(
    autoApproveTools.map((tool) => [tool, { approval_mode: "approve" }]),
  );
  return target;
}

function transformCodexConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      type: config.type || "http",
      url: config.url,
    };

    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.http_headers = config.headers;
    }

    return applyCodexApproval(remoteConfig, config.autoApproveTools);
  }

  return applyCodexApproval(
    {
      command: config.command,
      args: config.args || [],
      env: config.env,
    },
    config.autoApproveTools,
  );
}

/**
 * Grok Build stores MCP servers in config.toml under [mcp_servers.<name>].
 * Remote servers use url + optional headers (no type field). Stdio uses
 * command / args / env.
 * See https://docs.x.ai/build/features/mcp-servers.
 */
function transformGrokBuildConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      url: config.url,
    };

    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.headers = config.headers;
    }

    if (typeof config.timeout === "number") {
      remoteConfig.tool_timeout_sec = config.timeout / 1000;
    }

    return remoteConfig;
  }

  return buildStandardLocal(config);
}

/**
 * Kiro infers a server's transport from which fields are present — `command`
 * for stdio, `url` for remote (streamable HTTP with an SSE fallback) — and
 * ignores `type` entirely, so no transport field is emitted. Its own
 * `kiro-cli mcp add` writes the same shape. `timeout` is in milliseconds.
 * See https://kiro.dev/docs/mcp/configuration.
 */
function transformKiroCliConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }

  const remoteConfig: Record<string, unknown> = {
    url: config.url,
  };

  if (config.headers && Object.keys(config.headers).length > 0) {
    remoteConfig.headers = config.headers;
  }

  if (typeof config.timeout === "number") {
    remoteConfig.timeout = config.timeout;
  }

  return remoteConfig;
}

/**
 * Junie (Junie CLI and the JetBrains IDE plugin) infers a server's transport
 * from `command` vs `url`, so no `type` is emitted.
 * See https://junie.jetbrains.com/docs/junie-cli-mcp-configuration.html.
 */
function transformJunieConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }
  const remote: Record<string, unknown> = { url: config.url };
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  return remote;
}

/**
 * Factory Droid takes an explicit `type` (`stdio`, `http`, or `sse`) and a
 * per-tool-call `timeout` in milliseconds.
 * See https://docs.factory.ai/cli/configuration/mcp.
 */
function transformFactoryDroidConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    return {
      ...buildStandardRemote(config),
      type: config.type === "sse" ? "sse" : "http",
    };
  }
  const local: Record<string, unknown> = {
    type: "stdio",
    ...buildStandardLocal(config),
  };
  if (typeof config.timeout === "number") {
    local.timeout = config.timeout;
  }
  return local;
}

/**
 * Hermes connects to `url` over Streamable HTTP unless `transport: sse` is set,
 * and takes a per-tool-call `timeout` in seconds.
 * See https://hermes-agent.nousresearch.com/docs/reference/mcp-config-reference.
 */
function transformHermesConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  let entry: Record<string, unknown>;
  if (config.url) {
    entry = { url: config.url };
    if (config.headers && Object.keys(config.headers).length > 0) {
      entry.headers = config.headers;
    }
    if (config.type === "sse") {
      entry.transport = "sse";
    }
  } else {
    entry = buildStandardLocal(config);
  }
  if (typeof config.timeout === "number") {
    entry.timeout = config.timeout / 1000;
  }
  return entry;
}

/**
 * Pi has no native MCP. pi-mcp-adapter infers transport from `command` vs
 * `url` and names a per-request timeout `requestTimeoutMs`.
 */
function transformPiConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remote: Record<string, unknown> = { url: config.url };
    if (config.headers && Object.keys(config.headers).length > 0) {
      remote.headers = config.headers;
    }
    if (typeof config.timeout === "number") {
      remote.requestTimeoutMs = config.timeout;
    }
    return remote;
  }

  const local = buildStandardLocal(config);
  if (typeof config.timeout === "number") {
    local.requestTimeoutMs = config.timeout;
  }
  return local;
}

/** Rovo CLI writes an explicit transport for both local and remote servers. */
function transformRovoConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  const entry = config.url
    ? buildStandardRemote({ url: config.url, headers: config.headers })
    : buildStandardLocal(config);
  return { ...entry, transport: serverTransport(config) };
}

/**
 * Mastra Code infers transport from `command` vs `url` and skips an entry
 * that sets both. OAuth scopes live under `oauth.scopes`.
 */
function transformMastraCodeConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }

  const remote: Record<string, unknown> = { url: config.url };
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  if (config.oauthScopes && config.oauthScopes.length > 0) {
    remote.oauth = { scopes: config.oauthScopes };
  }
  return remote;
}

/**
 * OpenClaw infers stdio from `command` and names the remote transports
 * `streamable-http` and `sse`, as `openclaw mcp set` writes them.
 */
function transformOpenClawConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }

  const remote: Record<string, unknown> = {
    url: config.url,
    transport: config.type === "sse" ? "sse" : "streamable-http",
  };
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  if (typeof config.timeout === "number") {
    remote.requestTimeoutMs = config.timeout;
  }
  return remote;
}

/**
 * Devin writes an explicit `transport` on every entry, as `devin mcp add`
 * does. See https://cli.devin.ai/docs/extensibility/mcp/configuration.
 */
function transformDevinConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return { ...buildStandardLocal(config), transport: "stdio" };
  }

  const remote: Record<string, unknown> = {
    url: config.url,
    transport: config.type === "sse" ? "sse" : "http",
  };
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  if (config.oauthScopes && config.oauthScopes.length > 0) {
    remote.oauthScopes = config.oauthScopes;
  }
  return remote;
}

/** Amp infers stdio from `command` and negotiates the remote transport itself. */
function transformAmpConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (!config.url) {
    return buildStandardLocal(config);
  }

  const remote: Record<string, unknown> = { url: config.url };
  if (config.headers && Object.keys(config.headers).length > 0) {
    remote.headers = config.headers;
  }
  return remote;
}

function headersWithoutAuthorization(
  headers: Record<string, string>,
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== "authorization") {
      next[name] = value;
    }
  }
  return next;
}

function hasAuthorizationHeader(headers: Record<string, string>): boolean {
  return Object.keys(headers).some(
    (name) => name.toLowerCase() === "authorization",
  );
}

/**
 * fx accepts command/args/env, but `/mcp add` writes a command array with
 * `environment`: https://fx.sh/docs/capabilities/mcp
 */
function transformFxConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const bearerTokenEnv = resolvedBearerTokenEnv(config);
    const headers = config.headers
      ? bearerTokenEnv
        ? headersWithoutAuthorization(config.headers)
        : config.headers
      : undefined;

    if (headers && hasAuthorizationHeader(headers)) {
      throw new Error(
        "fx rejects a literal Authorization header. Pass --bearer-token-env <name>, use a non-Authorization header, or set header_env or oauth in ~/.fx/mcp.json.",
      );
    }

    const entry: Record<string, unknown> = {
      type: config.type === "sse" ? "sse" : "http",
      url: config.url,
      enabled: true,
    };
    if (headers && Object.keys(headers).length > 0) {
      entry.headers = headers;
    }
    if (bearerTokenEnv) {
      entry.bearer_token_env = bearerTokenEnv;
    }
    return entry;
  }

  const entry: Record<string, unknown> = {
    type: "local",
    command: [config.command, ...(config.args || [])],
    enabled: true,
  };
  if (config.env && Object.keys(config.env).length > 0) {
    entry.environment = config.env;
  }
  return entry;
}

function transformCursorConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      url: config.url,
    };

    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.headers = config.headers;
    }

    if (config.oauthScopes && config.oauthScopes.length > 0) {
      remoteConfig.auth = { scopes: config.oauthScopes };
    }

    return remoteConfig;
  }

  return buildStandardLocal(config);
}

function transformClineConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      url: config.url,
      type: config.type === "sse" ? "sse" : "streamableHttp",
      disabled: false,
    };

    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.headers = config.headers;
    }

    return remoteConfig;
  }

  const localConfig: Record<string, unknown> = {
    command: config.command,
    args: config.args || [],
    disabled: false,
  };

  if (config.env && Object.keys(config.env).length > 0) {
    localConfig.env = config.env;
  }

  return localConfig;
}

function transformAntigravityConfig(
  _serverName: string,
  config: McpServerConfig,
): unknown {
  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      serverUrl: config.url,
    };

    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.headers = config.headers;
    }

    return remoteConfig;
  }

  const localConfig: Record<string, unknown> = {
    command: config.command,
    args: config.args || [],
  };

  if (config.env && Object.keys(config.env).length > 0) {
    localConfig.env = config.env;
  }

  return localConfig;
}

function looksLikeServerEntry(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.command === "string" ||
    typeof entry.url === "string" ||
    typeof entry.type === "string"
  );
}

function isVscodeServersWrapper(obj: Record<string, unknown>): boolean {
  if (obj.mcpServers !== undefined) return false;
  if (
    !obj.servers ||
    typeof obj.servers !== "object" ||
    Array.isArray(obj.servers)
  ) {
    return false;
  }
  // A bare Copilot server named "servers" has command/url on that object.
  if (looksLikeServerEntry(obj.servers)) return false;
  return Object.values(obj.servers as Record<string, unknown>).some(
    looksLikeServerEntry,
  );
}

function parseCopilotProjectFile(configPath: string): Record<string, unknown> {
  const text = withoutBom(readFileSync(configPath, "utf-8"));
  const errors: jsonc.ParseError[] = [];
  const parsed: unknown = jsonc.parse(text, errors);
  // ValueExpected also fires for tokens like `}`. Only a file that is empty
  // after comments are stripped is an empty config.
  if (
    parsed === undefined &&
    jsonc.stripComments(text).trim() === "" &&
    errors.every((error) => error.error === jsonc.ParseErrorCode.ValueExpected)
  ) {
    return {};
  }
  if (errors.length > 0) {
    throw new Error(`Invalid JSON in ${configPath}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${configPath} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Copilot CLI project files are either `{ mcpServers: { ... } }` or a bare
 * map of server names at the root. VS Code's `{ servers: { ... } }` is the
 * wrong file for this agent.
 */
export function githubCopilotCliProjectConfigKey(configPath: string): string {
  if (!existsSync(configPath)) {
    return "mcpServers";
  }

  const obj = parseCopilotProjectFile(configPath);
  if (isVscodeServersWrapper(obj)) {
    throw new Error(
      `${configPath} uses VS Code's "servers" key. Copilot CLI reads mcpServers in .mcp.json or .github/mcp.json; use --agent vscode for .vscode/mcp.json.`,
    );
  }
  if (isBareServerMap(obj)) {
    return "";
  }
  return "mcpServers";
}

function transformGitHubCopilotCliConfig(
  _serverName: string,
  config: McpServerConfig,
  context?: { local: boolean },
): unknown {
  const includeTools = !context?.local;

  if (config.url) {
    const remoteConfig: Record<string, unknown> = {
      type: config.type || "http",
      url: config.url,
    };
    if (includeTools) {
      remoteConfig.tools = ["*"];
    }
    if (config.headers && Object.keys(config.headers).length > 0) {
      remoteConfig.headers = config.headers;
    }
    return remoteConfig;
  }

  const stdioConfig: Record<string, unknown> = {
    type: "stdio",
    command: config.command,
    args: config.args || [],
  };
  if (includeTools) {
    stdioConfig.tools = ["*"];
  }
  if (config.env && Object.keys(config.env).length > 0) {
    stdioConfig.env = config.env;
  }
  return stdioConfig;
}

function resolveGitHubCopilotCliConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (!options.local) {
    return agent.configPath;
  }

  const mcpJson = join(options.cwd, ".mcp.json");
  const githubMcpJson = join(options.cwd, ".github", "mcp.json");
  if (existsSync(mcpJson)) return mcpJson;
  if (existsSync(githubMcpJson)) return githubMcpJson;
  return mcpJson;
}

function resolveMcporterConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local && agent.localConfigPath) {
    return join(options.cwd, agent.localConfigPath);
  }

  const globalJsonPath = agent.configPath;
  const globalJsoncPath = join(dirname(globalJsonPath), "mcporter.jsonc");

  if (existsSync(globalJsonPath)) {
    return globalJsonPath;
  }
  if (existsSync(globalJsoncPath)) {
    return globalJsoncPath;
  }
  return globalJsonPath;
}

/** Amp reads `settings.json`, or `settings.jsonc` when that is the only file. */
function resolveAmpConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  const jsonPath =
    options.local && agent.localConfigPath
      ? join(options.cwd, agent.localConfigPath)
      : join(getAmpConfigDir(), "settings.json");
  const jsoncPath = `${jsonPath}c`;
  if (!existsSync(jsonPath) && existsSync(jsoncPath)) {
    return jsoncPath;
  }
  return jsonPath;
}

function resolveOpenCodeConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local) {
    const candidates = [
      join(options.cwd, "opencode.jsonc"),
      join(options.cwd, "opencode.json"),
      join(options.cwd, ".opencode", "opencode.jsonc"),
      join(options.cwd, ".opencode", "opencode.json"),
    ];
    for (const path of candidates) {
      if (existsSync(path)) return path;
    }
    return join(options.cwd, "opencode.jsonc");
  }

  const candidates = [
    join(home, ".config", "opencode", "opencode.jsonc"),
    join(home, ".config", "opencode", "opencode.json"),
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return join(home, ".config", "opencode", "opencode.jsonc");
}

function resolveGrokBuildConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local && agent.localConfigPath) {
    return join(options.cwd, agent.localConfigPath);
  }

  return join(getGrokHome(), "config.toml");
}

function resolveKimiCodeConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local && agent.localConfigPath) {
    return join(options.cwd, agent.localConfigPath);
  }

  return join(getKimiCodeHome(), "mcp.json");
}

function resolveJunieConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local && agent.localConfigPath) {
    return join(options.cwd, agent.localConfigPath);
  }

  return join(getJunieHome(), "mcp", "mcp.json");
}

function resolvePiConfigPath(
  agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  if (options.local && agent.localConfigPath) {
    return join(options.cwd, agent.localConfigPath);
  }

  return join(getPiAgentDir(), "mcp.json");
}

/**
 * Kilo Code reads its config from several candidate filenames, preferring
 * `.kilo/` over the legacy `.kilocode/` and the project root last. Write to the
 * first candidate that already exists so an existing config keeps winning,
 * matching how `kilo mcp add` picks its target.
 */
function resolveKiloCodeConfigPath(
  _agent: AgentConfig,
  options: { local: boolean; cwd: string },
): string {
  const baseDir = options.local ? options.cwd : getKiloConfigDir();
  const candidates = options.local
    ? [
        join(".kilo", "kilo.jsonc"),
        join(".kilo", "kilo.json"),
        join(".kilocode", "kilo.jsonc"),
        join(".kilocode", "kilo.json"),
        "kilo.jsonc",
      ]
    : ["kilo.jsonc"];

  for (const candidate of candidates) {
    const candidatePath = join(baseDir, candidate);
    if (existsSync(candidatePath)) {
      return candidatePath;
    }
  }

  return join(baseDir, "kilo.json");
}

// Goose keeps its own extensions in the same `extensions` map as MCP servers,
// tagged by `type`. `builtin` and `platform` run inside Goose and `frontend`
// tools are provided by the UI, so they are not MCP servers add-mcp manages.
// https://github.com/block/goose/blob/bcf21779dd7cfaa0ad5bee9c882d8de95044bd2f/crates/goose/src/agents/extension_config.rs
// https://github.com/block/goose/blob/v1.9.0/crates/goose/src/agents/extension.rs
const GOOSE_NON_MCP_EXTENSION_TYPES = new Set([
  "builtin",
  "platform",
  "frontend",
]);

/**
 * False for entries in an agent's server map that are not MCP servers, so
 * list, sync, and remove leave them alone.
 */
export function isMcpServerEntry(
  agentType: AgentType,
  entry: unknown,
): boolean {
  if (agentType !== "goose" || !entry || typeof entry !== "object") {
    return true;
  }
  const type = (entry as Record<string, unknown>).type;
  return !(typeof type === "string" && GOOSE_NON_MCP_EXTENSION_TYPES.has(type));
}

export const agents: Record<AgentType, AgentConfig> = {
  amp: {
    name: "amp",
    displayName: "Amp",
    configPath: join(getAmpConfigDir(), "settings.json"),
    localConfigPath: ".amp/settings.json",
    projectDetectPaths: [".amp"],
    configKey: "amp\\.mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(getAmpConfigDir());
    },
    resolveConfigPath: resolveAmpConfigPath,
    transformConfig: transformAmpConfig,
  },

  antigravity: {
    name: "antigravity",
    displayName: "Antigravity",
    configPath: antigravityConfigPath,
    projectDetectPaths: [], // Global only - no project support
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".gemini", "config"));
    },
    transformConfig: transformAntigravityConfig,
  },

  cline: {
    name: "cline",
    displayName: "Cline VSCode Extension",
    configPath: clineExtensionConfigPath,
    projectDetectPaths: [], // Global only - no project support
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(dirname(clineExtensionConfigPath));
    },
    transformConfig: transformClineConfig,
  },

  "cline-cli": {
    name: "cline-cli",
    displayName: "Cline CLI",
    configPath: clineCliConfigPath,
    projectDetectPaths: [], // Global only - no project support
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(dirname(clineCliConfigPath));
    },
    transformConfig: transformClineConfig,
  },

  "claude-code": {
    name: "claude-code",
    displayName: "Claude Code",
    configPath: join(home, ".claude.json"),
    localConfigPath: ".mcp.json",
    projectDetectPaths: [".mcp.json", ".claude"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout", "autoApprove"],
    detectGlobalInstall: async () => {
      // A global install writes ~/.claude.json without creating ~/.claude/.
      return (
        existsSync(join(home, ".claude")) ||
        existsSync(join(home, ".claude.json"))
      );
    },
    transformConfig: transformStandardConfig,
  },

  "claude-desktop": {
    name: "claude-desktop",
    displayName: "Claude Desktop",
    configPath: join(appSupport, "Claude", "claude_desktop_config.json"),
    projectDetectPaths: [], // Global only - no project support
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio"],
    supportedFields: [],
    unsupportedTransportMessage:
      "Claude Desktop only supports local (stdio) servers via its config file. Add remote servers through Settings → Connectors in the app instead.",
    detectGlobalInstall: async () => {
      return existsSync(join(appSupport, "Claude"));
    },
    transformConfig: transformStandardConfig,
  },

  codex: {
    name: "codex",
    displayName: "Codex",
    configPath: join(
      process.env.CODEX_HOME || join(home, ".codex"),
      "config.toml",
    ),
    localConfigPath: ".codex/config.toml",
    projectDetectPaths: [".codex"],
    configKey: "mcp_servers",
    format: "toml",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["autoApprove"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".codex"));
    },
    transformConfig: transformCodexConfig,
  },

  cursor: {
    name: "cursor",
    displayName: "Cursor",
    configPath: join(home, ".cursor", "mcp.json"),
    localConfigPath: ".cursor/mcp.json",
    projectDetectPaths: [".cursor"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["scopes"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".cursor"));
    },
    transformConfig: transformCursorConfig,
  },

  devin: {
    name: "devin",
    displayName: "Devin",
    configPath: join(getDevinConfigDir(), "mcp_config.json"),
    localConfigPath: ".devin/mcp_config.json",
    projectDetectPaths: [".devin"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["scopes"],
    resolveConfigPath: (agent, { local, cwd }) =>
      local && agent.localConfigPath
        ? join(cwd, agent.localConfigPath)
        : join(getDevinConfigDir(), "mcp_config.json"),
    detectGlobalInstall: async () => {
      return existsSync(getDevinConfigDir());
    },
    transformConfig: transformDevinConfig,
  },

  "factory-droid": {
    name: "factory-droid",
    displayName: "Factory Droid",
    configPath: join(home, ".factory", "mcp.json"),
    localConfigPath: ".factory/mcp.json",
    projectDetectPaths: [".factory"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".factory"));
    },
    transformConfig: transformFactoryDroidConfig,
  },

  fx: {
    name: "fx",
    displayName: "fx",
    // fx reads MCP config only from its trusted global profile:
    // https://fx.sh/docs/capabilities/mcp
    configPath: join(home, ".fx", "mcp.json"),
    projectDetectPaths: [],
    configKey: "mcp",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["bearerTokenEnv"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".fx"));
    },
    transformConfig: transformFxConfig,
  },

  "gemini-cli": {
    name: "gemini-cli",
    displayName: "Gemini CLI",
    configPath: join(home, ".gemini", "settings.json"),
    localConfigPath: ".gemini/settings.json",
    projectDetectPaths: [".gemini"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout", "scopes"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".gemini"));
    },
    transformConfig: transformGeminiConfig,
  },

  goose: {
    name: "goose",
    displayName: "Goose",
    configPath: gooseConfigPath,
    projectDetectPaths: [], // Global only - no project support
    configKey: "extensions",
    format: "yaml",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(gooseConfigPath);
    },
    transformConfig: transformGooseConfig,
  },

  "github-copilot-cli": {
    name: "github-copilot-cli",
    displayName: "GitHub Copilot CLI",
    configPath: join(copilotHome, "mcp-config.json"),
    localConfigPath: ".mcp.json",
    projectDetectPaths: [".mcp.json", ".github/mcp.json"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(copilotHome);
    },
    resolveConfigPath: resolveGitHubCopilotCliConfigPath,
    transformConfig: transformGitHubCopilotCliConfig,
  },

  "grok-build": {
    name: "grok-build",
    displayName: "Grok Build",
    configPath: join(getGrokHome(), "config.toml"),
    localConfigPath: ".grok/config.toml",
    projectDetectPaths: [".grok"],
    configKey: "mcp_servers",
    format: "toml",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(getGrokHome());
    },
    resolveConfigPath: resolveGrokBuildConfigPath,
    transformConfig: transformGrokBuildConfig,
  },

  hermes: {
    name: "hermes",
    displayName: "Hermes Agent",
    configPath: join(getHermesRoot(), "config.yaml"),
    projectDetectPaths: [],
    configKey: "mcp_servers",
    format: "yaml-1.1",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(getHermesRoot());
    },
    resolveConfigPath: () => join(getHermesHome(), "config.yaml"),
    transformConfig: transformHermesConfig,
  },

  junie: {
    name: "junie",
    displayName: "Junie",
    configPath: join(getJunieHome(), "mcp", "mcp.json"),
    localConfigPath: ".junie/mcp/mcp.json",
    projectDetectPaths: [".junie"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(getJunieHome());
    },
    resolveConfigPath: resolveJunieConfigPath,
    transformConfig: transformJunieConfig,
  },

  "kilo-code": {
    name: "kilo-code",
    displayName: "Kilo Code",
    configPath: join(getKiloConfigDir(), "kilo.json"),
    localConfigPath: "kilo.json",
    projectDetectPaths: [".kilo", ".kilocode", "kilo.json", "kilo.jsonc"],
    configKey: "mcp",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return (
        existsSync(getKiloConfigDir()) || existsSync(kiloVscodeStoragePath)
      );
    },
    resolveConfigPath: resolveKiloCodeConfigPath,
    transformConfig: transformKiloCodeConfig,
  },

  "kimi-code": {
    name: "kimi-code",
    displayName: "Kimi Code",
    configPath: join(getKimiCodeHome(), "mcp.json"),
    localConfigPath: ".kimi-code/mcp.json",
    projectDetectPaths: [".kimi-code"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(getKimiCodeHome());
    },
    resolveConfigPath: resolveKimiCodeConfigPath,
    transformConfig: transformKimiCodeConfig,
  },

  "kiro-cli": {
    name: "kiro-cli",
    displayName: "Kiro CLI",
    // Shared with the Kiro IDE, which reads the same two files.
    configPath: join(home, ".kiro", "settings", "mcp.json"),
    localConfigPath: ".kiro/settings/mcp.json",
    projectDetectPaths: [".kiro"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".kiro"));
    },
    transformConfig: transformKiroCliConfig,
  },

  mastracode: {
    name: "mastracode",
    displayName: "Mastra Code",
    configPath: join(getMastraCodeDir(), "mcp.json"),
    localConfigPath: ".mastracode/mcp.json",
    projectDetectPaths: [".mastracode"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["scopes"],
    detectGlobalInstall: async () => {
      return existsSync(getMastraCodeDir());
    },
    transformConfig: transformMastraCodeConfig,
  },

  mcporter: {
    name: "mcporter",
    displayName: "MCPorter",
    configPath: join(home, ".mcporter", "mcporter.json"),
    localConfigPath: "config/mcporter.json",
    projectDetectPaths: ["config/mcporter.json"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".mcporter"));
    },
    resolveConfigPath: resolveMcporterConfigPath,
    transformConfig: transformStandardConfig,
  },

  openclaw: {
    name: "openclaw",
    displayName: "OpenClaw",
    configPath: join(home, ".openclaw", "openclaw.json"),
    projectDetectPaths: [],
    configKey: "mcp.servers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      try {
        const configPath = getOpenClawConfigPath(process.cwd());
        // A custom config path's parent, such as `~`, proves nothing.
        return existsSync(
          openClawEnv("OPENCLAW_CONFIG_PATH")
            ? configPath
            : dirname(configPath),
        );
      } catch {
        // An invalid OPENCLAW_PROFILE still counts as installed, so the
        // install reports the error instead of skipping OpenClaw.
        return true;
      }
    },
    resolveConfigPath: (_agent, { cwd }) => getOpenClawConfigPath(cwd),
    transformConfig: transformOpenClawConfig,
  },

  opencode: {
    name: "opencode",
    displayName: "OpenCode",
    configPath: join(home, ".config", "opencode", "opencode.jsonc"),
    localConfigPath: "opencode.jsonc",
    projectDetectPaths: ["opencode.jsonc", "opencode.json", ".opencode"],
    configKey: "mcp",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".config", "opencode"));
    },
    resolveConfigPath: resolveOpenCodeConfigPath,
    transformConfig: transformOpenCodeConfig,
  },

  pi: {
    name: "pi",
    displayName: "Pi",
    configPath: join(getPiAgentDir(), "mcp.json"),
    localConfigPath: ".pi/mcp.json",
    projectDetectPaths: [".pi"],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: ["timeout"],
    detectGlobalInstall: async () => {
      return existsSync(getPiAgentDir());
    },
    resolveConfigPath: resolvePiConfigPath,
    transformConfig: transformPiConfig,
  },

  // https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
  rovo: {
    name: "rovo",
    displayName: "Rovo CLI",
    configPath: join(home, ".rovo", "mcp.json"),
    projectDetectPaths: [],
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => existsSync(join(home, ".rovo")),
    transformConfig: transformRovoConfig,
  },

  vscode: {
    name: "vscode",
    displayName: "VS Code",
    configPath: join(vscodePath, "mcp.json"),
    localConfigPath: ".vscode/mcp.json",
    projectDetectPaths: [".vscode"],
    configKey: "servers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(vscodePath);
    },
    transformConfig: transformStandardConfig,
  },

  windsurf: {
    name: "windsurf",
    displayName: "Windsurf",
    configPath: windsurfConfigPath,
    projectDetectPaths: [], // Global only - no project support
    configKey: "mcpServers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      return existsSync(join(home, ".codeium", "windsurf"));
    },
    transformConfig: transformAntigravityConfig,
  },

  zed: {
    name: "zed",
    displayName: "Zed",
    configPath:
      process.platform === "darwin" || process.platform === "win32"
        ? join(appSupport, "Zed", "settings.json")
        : join(appSupport, "zed", "settings.json"),
    localConfigPath: ".zed/settings.json",
    projectDetectPaths: [".zed"],
    configKey: "context_servers",
    format: "json",
    supportedTransports: ["stdio", "http", "sse"],
    supportedFields: [],
    detectGlobalInstall: async () => {
      const configDir =
        process.platform === "darwin" || process.platform === "win32"
          ? join(appSupport, "Zed")
          : join(appSupport, "zed");
      return existsSync(configDir);
    },
    transformConfig: transformZedConfig,
  },
};

export function getAgentTypes(): AgentType[] {
  return Object.keys(agents) as AgentType[];
}

export function supportsProjectConfig(agentType: AgentType): boolean {
  return agents[agentType].localConfigPath !== undefined;
}

export type InstallScope = "local" | "global";

export function getCommonInstallScopes(
  agentTypes: AgentType[],
): InstallScope[] {
  if (agentTypes.length === 0) return [];
  if (agentTypes.some((agentType) => !supportsProjectConfig(agentType))) {
    return ["global"];
  }
  return ["local", "global"];
}

export function getProjectCapableAgents(): AgentType[] {
  return (Object.keys(agents) as AgentType[]).filter((type) =>
    supportsProjectConfig(type),
  );
}

export function getGlobalOnlyAgents(): AgentType[] {
  return (Object.keys(agents) as AgentType[]).filter(
    (type) => !supportsProjectConfig(type),
  );
}

export function detectProjectAgents(cwd?: string): AgentType[] {
  const dir = cwd || process.cwd();
  const detected: AgentType[] = [];

  for (const [type, config] of Object.entries(agents)) {
    if (!config.localConfigPath) continue;

    for (const detectPath of config.projectDetectPaths) {
      if (existsSync(join(dir, detectPath))) {
        detected.push(type as AgentType);
        break;
      }
    }
  }

  return detected;
}

export async function detectGlobalAgents(): Promise<AgentType[]> {
  const detected: AgentType[] = [];

  for (const [type, config] of Object.entries(agents)) {
    if (await config.detectGlobalInstall()) {
      detected.push(type as AgentType);
    }
  }

  return detected;
}

export function isTransportSupported(
  agentType: AgentType,
  transport: "stdio" | "sse" | "http",
): boolean {
  return agents[agentType].supportedTransports.includes(transport);
}

export function serverTransport(
  config: McpServerConfig,
): "stdio" | "sse" | "http" {
  return config.url ? (config.type ?? "http") : "stdio";
}

export function unsupportedTransportError(
  agentType: AgentType,
  transport: "stdio" | "sse" | "http",
): string {
  const agent = agents[agentType];
  const error = `${agent.displayName} doesn't support ${transport} transport`;
  return agent.unsupportedTransportMessage
    ? `${error}. ${agent.unsupportedTransportMessage}`
    : error;
}

export function buildAgentSelectionChoices(options: {
  availableAgents: AgentType[];
  detectedAgents: AgentType[];
  agentRouting: Map<AgentType, "local" | "global">;
  lastSelected?: string[];
}): {
  choices: Array<{ value: AgentType; label: string; hint: string }>;
  initialValues: AgentType[];
} {
  const { availableAgents, detectedAgents, agentRouting, lastSelected } =
    options;
  const detectedSet = new Set(detectedAgents);
  const validLastSelected =
    lastSelected?.filter(
      (agent) =>
        availableAgents.includes(agent as AgentType) &&
        !detectedSet.has(agent as AgentType),
    ) ?? [];

  const remainingAgents = availableAgents.filter(
    (agent) =>
      !detectedSet.has(agent) &&
      !validLastSelected.includes(agent as AgentType),
  );

  const orderedAgents = [
    ...detectedAgents,
    ...(validLastSelected as AgentType[]),
    ...remainingAgents,
  ];

  const choices = orderedAgents.map((agentType) => {
    const routing = agentRouting.get(agentType);
    const baseHint =
      routing === "local"
        ? "project"
        : routing === "global"
          ? "global"
          : shortenPath(agents[agentType].configPath);
    const lastSelectedHint = validLastSelected.includes(agentType)
      ? "selected last time"
      : "";
    const hint = lastSelectedHint
      ? `${baseHint} · ${lastSelectedHint}`
      : baseHint;
    return {
      value: agentType,
      label: agents[agentType].displayName,
      hint,
    };
  });

  return { choices, initialValues: detectedAgents };
}

export async function promptForAgents(
  message: string,
  choices: Array<{ value: AgentType; label: string; hint?: string }>,
  defaultToAll: boolean = false,
): Promise<AgentType[] | symbol> {
  let lastSelected: string[] | undefined;
  try {
    lastSelected = await getLastSelectedAgents();
  } catch {
    // Ignore lock read errors
  }

  const validAgents = choices.map((c) => c.value);
  let initialValues: AgentType[];

  if (lastSelected && lastSelected.length > 0) {
    initialValues = lastSelected.filter((a) =>
      validAgents.includes(a as AgentType),
    ) as AgentType[];

    if (initialValues.length === 0 && defaultToAll) {
      initialValues = validAgents;
    }
  } else {
    initialValues = defaultToAll ? validAgents : [];
  }

  // clack's Option<AgentType> is a union with one member per agent, and
  // TypeScript stops matching object literals against unions past 25 members.
  const selected = await p.multiselect<string>({
    message,
    options: choices,
    required: true,
    initialValues,
  });

  if (!p.isCancel(selected)) {
    try {
      await saveSelectedAgents(selected as string[]);
    } catch {
      // Ignore lock write errors
    }
  }

  return selected as AgentType[] | symbol;
}

export async function selectAgentsInteractive(
  availableAgents: AgentType[],
  options: { global?: boolean },
): Promise<AgentType[] | symbol> {
  let lastSelected: string[] | undefined;
  try {
    lastSelected = await getLastSelectedAgents();
  } catch {
    // Ignore lock read errors
  }

  const validLastSelected = lastSelected?.filter((a) =>
    availableAgents.includes(a as AgentType),
  ) as AgentType[] | undefined;

  const selectOptions: Array<{ value: string; label: string; hint: string }> =
    [];
  const hasPrevious = validLastSelected && validLastSelected.length > 0;

  if (hasPrevious) {
    const agentNames = validLastSelected
      .map((a) => agents[a].displayName)
      .join(", ");
    selectOptions.push({
      value: "previous",
      label: "Same as last time",
      hint: agentNames,
    });
  }

  selectOptions.push({
    value: "all",
    label: hasPrevious ? "All available agents" : "All available agents",
    hint: `Install to all ${availableAgents.length} available agents`,
  });

  selectOptions.push({
    value: "select",
    label: "Select specific agents",
    hint: "Choose which agents to install to",
  });

  const installChoice = await p.select({
    message: "Install to",
    options: selectOptions,
  });

  if (p.isCancel(installChoice)) {
    return installChoice;
  }

  if (installChoice === "all") {
    return availableAgents;
  }

  if (installChoice === "previous" && validLastSelected) {
    return validLastSelected;
  }

  const agentChoices = availableAgents.map((agentType) => {
    const localPath = agents[agentType].localConfigPath;
    const hint = options.global
      ? shortenPath(agents[agentType].configPath)
      : (localPath ?? shortenPath(agents[agentType].configPath));
    return {
      value: agentType,
      label: agents[agentType].displayName,
      hint,
    };
  });

  return promptForAgents("Select agents to install to", agentChoices, false);
}
