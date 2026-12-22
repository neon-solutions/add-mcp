import type { OptionalField } from "./schema.js";

export type AgentType =
  | "amp"
  | "antigravity"
  | "cline"
  | "cline-cli"
  | "claude-code"
  | "claude-desktop"
  | "codex"
  | "cursor"
  | "devin"
  | "factory-droid"
  | "fx"
  | "gemini-cli"
  | "goose"
  | "github-copilot-cli"
  | "grok-build"
  | "hermes"
  | "junie"
  | "kilo-code"
  | "kimi-code"
  | "kiro-cli"
  | "mastracode"
  | "mcporter"
  | "openclaw"
  | "opencode"
  | "pi"
  | "rovo"
  | "vscode"
  | "windsurf"
  | "zed";

export const agentAliases: Record<string, AgentType> = {
  ampcode: "amp",
  "cline-vscode": "cline",
  codeium: "windsurf",
  cascade: "windsurf",
  droid: "factory-droid",
  factory: "factory-droid",
  gemini: "gemini-cli",
  "github-copilot": "vscode",
  grok: "grok-build",
  "hermes-agent": "hermes",
  kilo: "kilo-code",
  kilocode: "kilo-code",
  kimi: "kimi-code",
  kiro: "kiro-cli",
  mastra: "mastracode",
  "pi-agent": "pi",
};

/** `yaml` is YAML 1.2; `yaml-1.1` is for agents whose parser reads `on`, `off`, and `0123` the YAML 1.1 way. */
export type ConfigFormat = "json" | "yaml" | "yaml-1.1" | "toml";

export interface AgentConfig {
  /** Internal name */
  name: string;
  /** Display name for UI */
  displayName: string;
  /** Global config file path */
  configPath: string;
  /** Local (project-level) config file path, if supported */
  localConfigPath?: string;
  /** Paths to check for project-level detection (relative to cwd) */
  projectDetectPaths: string[];
  /**
   * Key in config file where MCP servers are stored. Dots separate nested
   * keys; `\.` is a dot inside one key (Amp's `amp\.mcpServers`).
   */
  configKey: string;
  /** Optional key for project-level config when different from global configKey */
  localConfigKey?: string;
  /** Config file format */
  format: ConfigFormat;
  /** Supported transport types for this agent */
  supportedTransports: ("stdio" | "sse" | "http")[];
  /**
   * Optional, capability-gated server fields this agent understands (e.g.
   * `timeout`, `scopes`). Any optional field not listed here is stripped from
   * the canonical config before {@link transformConfig} runs, so a client never
   * receives a field it cannot interpret. Use an empty array for agents that
   * only support the core fields.
   */
  supportedFields: OptionalField[];
  /** Shown when a user tries to use an unsupported transport */
  unsupportedTransportMessage?: string;
  /** Function to detect if agent is installed globally */
  detectGlobalInstall: () => Promise<boolean>;
  /** Optional function to dynamically resolve config path */
  resolveConfigPath?: (
    agent: AgentConfig,
    options: { local: boolean; cwd: string },
  ) => string;
  /**
   * Transform the canonical, field-gated server config into this agent's
   * concrete on-disk schema. Required for every agent: transforms must build a
   * fresh object with only the keys the client understands, which structurally
   * guarantees no unknown fields leak into a written config.
   */
  transformConfig: (
    serverName: string,
    config: McpServerConfig,
    context?: { local: boolean; configKey?: string },
  ) => unknown;
}

export type SourceType = "remote" | "package" | "command";

export interface ParsedSource {
  type: SourceType;
  /** For remote: the URL; for package: package name; for command: full command */
  value: string;
  /** Inferred server name */
  inferredName: string;
}

export type TransportType = "sse" | "http";

export interface McpServerConfig {
  /** For remote servers */
  type?: TransportType;
  url?: string;
  headers?: Record<string, string>;
  /** For local stdio servers */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  /**
   * Request timeout in milliseconds for remote servers. Capability-gated:
   * only emitted for agents that list `"timeout"` in `supportedFields`.
   */
  timeout?: number;
  /**
   * OAuth scopes to request for remote servers. Capability-gated: only emitted
   * for agents that list `"scopes"` in `supportedFields`, each mapping it into
   * their own native shape (e.g. Cursor `auth.scopes`, Gemini `oauth.scopes`).
   */
  oauthScopes?: string[];
  /**
   * Tools to auto-approve (skip the agent's per-call approval prompt). An empty
   * array means "all tools". This is an install directive rather than a literal
   * server-config key: capability-gated via `"autoApprove"` in `supportedFields`
   * and each supporting agent applies it in its own way (e.g. Codex emits
   * approval modes in its config; Claude Code writes permission allow rules to a
   * separate settings file). It is never written into a server entry verbatim.
   */
  autoApproveTools?: string[];
  bearerTokenEnv?: string;
}

export interface ConfigFile {
  [key: string]: unknown;
}
