import { existsSync, readFileSync, statSync } from "fs";
import { basename } from "path";
import {
  MAX_SCAN_FILE_BYTES,
  scanAgentConfigFiles,
  type GuardFinding,
  type GuardSeverity,
  type VirtualFile,
} from "agent-config-guard";
import type { AgentType } from "./types.js";
import { agents, detectGlobalAgents, detectProjectAgents } from "./agents.js";
import { getConfigPath } from "./installer.js";
import {
  listInstalledServers,
  normalizeStoredCommand,
  type InstalledServer,
} from "./reader.js";

export interface AuditInstalledOptions {
  global?: boolean;
  agents?: AgentType[];
  cwd?: string;
  failOn?: GuardSeverity;
  checkOpsec?: boolean;
}

export interface AuditConfigFinding extends Omit<GuardFinding, "snippet"> {
  configPath: string;
  agentTypes: AgentType[];
}

export interface AuditInstalledResult {
  passed: boolean;
  scannedPaths: string[];
  findings: AuditConfigFinding[];
}

const SEVERITY_RANK: Record<GuardSeverity, number> = {
  error: 3,
  warning: 2,
  note: 1,
};

// Client-scoped runtime secret/variable placeholder patterns (strict ASCII so invisible/bidi
// Unicode characters are never masked from Trojan-Unicode detection).
const VSCODE_VAR_REF_RE =
  /\$\{(?:input|env|config|command):[A-Za-z0-9_.:/-]+\}/g;
const OPENCODE_VAR_REF_RE = /\{(?:env|file):[A-Za-z0-9_.:/~-]+\}/g;

function normalizeClientVariableRefs(
  text: string,
  agentTypes: AgentType[],
): string {
  let out = text;
  if (agentTypes.includes("vscode")) {
    out = out.replace(VSCODE_VAR_REF_RE, "${CLIENT_SECRET_REF}");
  }
  if (agentTypes.includes("opencode")) {
    out = out.replace(OPENCODE_VAR_REF_RE, "${CLIENT_SECRET_REF}");
  }
  return out;
}

function sanitizeParseErrorLocation(rawError: string): string {
  const lineCol = /line\s+(\d+)(?:\s*,?\s*col(?:umn)?\s+(\d+))?/i.exec(
    rawError,
  );
  if (lineCol) {
    return lineCol[2]
      ? ` (syntax error at line ${lineCol[1]}, column ${lineCol[2]})`
      : ` (syntax error at line ${lineCol[1]})`;
  }
  const pos = /position\s+(\d+)/i.exec(rawError);
  if (pos) {
    return ` (syntax error at offset ${pos[1]})`;
  }
  return "";
}

function syntheticScanFilename(configPath: string): string {
  const base = basename(configPath).toLowerCase();
  if (base.endsWith(".toml")) return ".codex/config.toml";
  if (base.endsWith(".yaml") || base.endsWith(".yml"))
    return ".claude/config.yaml";
  return ".mcp.json";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringRecordRefs(
  rec: Record<string, unknown>,
  agentTypes: AgentType[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] =
      typeof v === "string" ? normalizeClientVariableRefs(v, agentTypes) : v;
  }
  return out;
}

function normalizeInstalledServerForScan(
  raw: Record<string, unknown>,
  agentTypes: AgentType[],
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  const { command, args } = normalizeStoredCommand(raw);
  if (typeof command === "string" && command.length > 0) {
    normalized.command = command;
  }
  if (args.length > 0) {
    normalized.args = args;
  }
  const envCandidate = raw.env ?? raw.envs ?? raw.environment;
  if (isPlainRecord(envCandidate)) {
    normalized.env = normalizeStringRecordRefs(envCandidate, agentTypes);
  }
  const urlCandidate = raw.url ?? raw.uri ?? raw.serverUrl;
  if (typeof urlCandidate === "string" && urlCandidate.length > 0) {
    normalized.url = urlCandidate;
  }
  if (isPlainRecord(raw.headers)) {
    normalized.headers = normalizeStringRecordRefs(raw.headers, agentTypes);
  }
  return normalized;
}

function synthesizeNormalizedMcpJson(
  servers: InstalledServer[],
  agentTypes: AgentType[],
): string | null {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  for (const srv of servers) {
    const norm = normalizeInstalledServerForScan(srv.config, agentTypes);
    if (Object.keys(norm).length > 0) {
      mcpServers[srv.serverName] = norm;
    }
  }
  if (Object.keys(mcpServers).length === 0) {
    return null;
  }
  return JSON.stringify({ mcpServers }, null, 2);
}

/**
 * Audits installed MCP agent configuration files for hardcoded credentials,
 * shell command injection, Trojan-Unicode characters, and unpinned package execution.
 */
export async function auditInstalledServers(
  options: AuditInstalledOptions = {},
): Promise<AuditInstalledResult> {
  const failOn: GuardSeverity = options.failOn ?? "error";
  const isGlobal = options.global ?? false;
  const candidateAgents: AgentType[] =
    options.agents && options.agents.length > 0
      ? options.agents
      : isGlobal
        ? await detectGlobalAgents()
        : await detectProjectAgents(options.cwd);

  // Pre-check file sizes and readability BEFORE listInstalledServers allocates/parses any oversized config file.
  const oversizedPaths = new Map<
    string,
    { size: number; agents: Set<AgentType> }
  >();
  const unreadablePrePaths = new Map<string, Set<AgentType>>();
  const safeAgents: AgentType[] = [];
  for (const agentType of candidateAgents) {
    const agent = agents[agentType];
    if (!agent) continue;
    let cfgPath = "";
    try {
      cfgPath = getConfigPath(agent, {
        local: !isGlobal,
        cwd: options.cwd,
      });
    } catch {
      safeAgents.push(agentType);
      continue;
    }
    if (cfgPath && existsSync(cfgPath)) {
      try {
        const st = statSync(cfgPath);
        if (st.isDirectory()) {
          let set = unreadablePrePaths.get(cfgPath);
          if (!set) {
            set = new Set<AgentType>();
            unreadablePrePaths.set(cfgPath, set);
          }
          set.add(agentType);
          continue;
        }
        if (st.size > MAX_SCAN_FILE_BYTES) {
          let entry = oversizedPaths.get(cfgPath);
          if (!entry) {
            entry = { size: st.size, agents: new Set<AgentType>() };
            oversizedPaths.set(cfgPath, entry);
          }
          entry.agents.add(agentType);
          continue;
        }
      } catch {
        let set = unreadablePrePaths.get(cfgPath);
        if (!set) {
          set = new Set<AgentType>();
          unreadablePrePaths.set(cfgPath, set);
        }
        set.add(agentType);
        continue;
      }
    }
    safeAgents.push(agentType);
  }

  const scannedPaths: string[] = [];
  const findings: AuditConfigFinding[] = [];

  for (const [realPath, entry] of oversizedPaths.entries()) {
    scannedPaths.push(realPath);
    findings.push({
      ruleId: "ACG-SIZE",
      severity: "error",
      category: "execution",
      file: realPath,
      configPath: realPath,
      agentTypes: Array.from(entry.agents),
      span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      message: `Config file (${entry.size} bytes) exceeds maximum scan size (${MAX_SCAN_FILE_BYTES} bytes) and could not be inspected.`,
      fingerprint: `size:${realPath}`,
    });
  }

  for (const [realPath, agentSet] of unreadablePrePaths.entries()) {
    scannedPaths.push(realPath);
    findings.push({
      ruleId: "ACG-PARSE",
      severity: "error",
      category: "execution",
      file: realPath,
      configPath: realPath,
      agentTypes: Array.from(agentSet),
      span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      message: "Config file could not be read and could not be inspected.",
      fingerprint: `read:${realPath}`,
    });
  }

  const agentServersList =
    safeAgents.length > 0
      ? await listInstalledServers({
          global: options.global,
          agents: safeAgents,
          cwd: options.cwd,
        })
      : [];

  const pathMeta = new Map<
    string,
    {
      agents: Set<AgentType>;
      servers: InstalledServer[];
      errors: string[];
    }
  >();

  for (const entry of agentServersList) {
    if (!entry.configPath || !existsSync(entry.configPath)) continue;
    let rec = pathMeta.get(entry.configPath);
    if (!rec) {
      rec = { agents: new Set<AgentType>(), servers: [], errors: [] };
      pathMeta.set(entry.configPath, rec);
    }
    rec.agents.add(entry.agentType);
    rec.servers.push(...entry.servers);
    if (entry.error) {
      rec.errors.push(entry.error);
    }
  }

  const virtualFiles: Array<{
    virtualPath: string;
    realPath: string;
    agentTypes: AgentType[];
  }> = [];
  const filesToScan: VirtualFile[] = [];

  let idx = 0;
  for (const [realPath, rec] of pathMeta.entries()) {
    scannedPaths.push(realPath);
    const agentTypes = Array.from(rec.agents);

    let content: string | null = null;
    try {
      content = readFileSync(realPath, "utf8");
    } catch {
      findings.push({
        ruleId: "ACG-PARSE",
        severity: "error",
        category: "execution",
        file: realPath,
        configPath: realPath,
        agentTypes,
        span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
        message: "Config file could not be read and could not be inspected.",
        fingerprint: `read:${realPath}`,
      });
      continue;
    }

    if (rec.errors.length > 0) {
      const locSuffix = sanitizeParseErrorLocation(rec.errors[0] ?? "");
      findings.push({
        ruleId: "ACG-PARSE",
        severity: "error",
        category: "execution",
        file: realPath,
        configPath: realPath,
        agentTypes,
        span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
        message: `Config file could not be parsed${locSuffix} and could not be fully inspected.`,
        fingerprint: `parse:${realPath}`,
      });
    }

    const virtualPath = `slot-${idx++}/${syntheticScanFilename(realPath)}`;
    virtualFiles.push({ virtualPath, realPath, agentTypes });
    filesToScan.push({
      path: virtualPath,
      content: normalizeClientVariableRefs(content, agentTypes),
    });

    // Synthesize a canonical `.mcp.json` view from the agent-specific reader's parsed servers
    // so non-standard layouts (OpenCode `mcp` command arrays + `environment`, Zed `context_servers`,
    // OpenClaw `mcp.servers`, Amp `amp.mcpServers`, Goose `extensions`, Hermes `mcp_servers`)
    // receive full command-hazard, secret, and package-pinning inspection.
    const normalizedJson = synthesizeNormalizedMcpJson(rec.servers, agentTypes);
    if (normalizedJson) {
      const jsonVirtualPath = `slot-${idx++}/.mcp.json`;
      virtualFiles.push({
        virtualPath: jsonVirtualPath,
        realPath,
        agentTypes,
      });
      filesToScan.push({ path: jsonVirtualPath, content: normalizedJson });
    }
  }

  if (filesToScan.length > 0) {
    const scanRes = scanAgentConfigFiles(filesToScan, {
      checkOpsec: options.checkOpsec ?? false,
      failOn,
    });
    const byVirtual = new Map(virtualFiles.map((v) => [v.virtualPath, v]));
    const perVirtualOccurrence = new Map<string, number>();
    const seen = new Set<string>();
    for (const f of scanRes.findings) {
      const meta = byVirtual.get(f.file);
      const realPath = meta ? meta.realPath : f.file;
      const virtualOccKey = `${f.file}::${f.ruleId}::${f.message}`;
      const occIdx = perVirtualOccurrence.get(virtualOccKey) ?? 0;
      perVirtualOccurrence.set(virtualOccKey, occIdx + 1);
      const dedupeKey = `${realPath}::${f.ruleId}::${f.message}::#${occIdx}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const { snippet: _omitSnippet, ...safeFinding } = f;
      findings.push({
        ...safeFinding,
        file: realPath,
        configPath: realPath,
        agentTypes: meta ? meta.agentTypes : [],
      });
    }
  }

  const threshold = SEVERITY_RANK[failOn];
  const passed = !findings.some((f) => SEVERITY_RANK[f.severity] >= threshold);

  return {
    passed,
    scannedPaths,
    findings,
  };
}
