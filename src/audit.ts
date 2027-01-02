import { existsSync, readFileSync, statSync } from "fs";
import { basename } from "path";
import { parseDocument } from "yaml";
import {
  MAX_SCAN_FILE_BYTES,
  scanAgentConfigFiles,
  type GuardFinding,
  type GuardSeverity,
  type VirtualFile,
} from "agent-config-guard";
import type { AgentType } from "./types.js";
import { listInstalledServers } from "./reader.js";

export interface AuditInstalledOptions {
  global?: boolean;
  agents?: AgentType[];
  cwd?: string;
  failOn?: GuardSeverity;
  checkOpsec?: boolean;
}

export interface AuditConfigFinding extends GuardFinding {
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

function isYamlPath(configPath: string): boolean {
  const base = basename(configPath).toLowerCase();
  return base.endsWith(".yaml") || base.endsWith(".yml");
}

function syntheticScanFilename(configPath: string): string {
  const base = basename(configPath).toLowerCase();
  if (base.endsWith(".toml")) return ".codex/config.toml";
  if (isYamlPath(configPath)) return ".claude/config.yaml";
  return ".mcp.json";
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeServerEntry(
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  const cmd = raw.command ?? raw.cmd;
  if (typeof cmd === "string" || Array.isArray(cmd)) {
    normalized.command = cmd;
  }
  if (Array.isArray(raw.args)) {
    normalized.args = raw.args;
  }
  const env = raw.env ?? raw.envs;
  if (isPlainRecord(env)) {
    normalized.env = env;
  }
  const url = raw.url ?? raw.uri;
  if (typeof url === "string") {
    normalized.url = url;
  }
  if (isPlainRecord(raw.headers)) {
    normalized.headers = raw.headers;
  }
  return normalized;
}

function extractYamlMcpServersJson(
  content: string,
): { json: string | null; parseError?: string } {
  const doc = parseDocument(content, {
    merge: true,
    prettyErrors: false,
    logLevel: "error",
  });
  if (doc.errors.length > 0) {
    return {
      json: null,
      parseError: doc.errors[0]?.code ?? "YAML_PARSE_ERROR",
    };
  }
  let parsed: unknown;
  try {
    parsed = doc.toJSON();
  } catch {
    return {
      json: null,
      parseError: "YAML_CONVERSION_ERROR",
    };
  }
  if (!isPlainRecord(parsed)) {
    return { json: null };
  }

  const mcpServers: Record<string, Record<string, unknown>> = {};
  // Support Goose (`extensions`), Hermes (`mcp_servers`), and standard (`mcpServers` / `servers`) YAML layouts.
  const sections = [
    parsed.extensions,
    parsed.mcp_servers,
    parsed.mcpServers,
    parsed.servers,
  ];
  for (const section of sections) {
    if (!isPlainRecord(section)) continue;
    for (const [name, entry] of Object.entries(section)) {
      if (!isPlainRecord(entry)) continue;
      const normalized = normalizeServerEntry(entry);
      if (Object.keys(normalized).length > 0) {
        mcpServers[name] = normalized;
      }
    }
  }

  if (Object.keys(mcpServers).length === 0) {
    return { json: null };
  }
  return { json: JSON.stringify({ mcpServers }, null, 2) };
}

/**
 * Audits installed MCP agent configuration files for hardcoded credentials,
 * shell command injection, Trojan-Unicode characters, and unpinned package execution.
 */
export async function auditInstalledServers(
  options: AuditInstalledOptions = {},
): Promise<AuditInstalledResult> {
  const failOn: GuardSeverity = options.failOn ?? "error";
  const agentServersList = await listInstalledServers({
    global: options.global,
    agents: options.agents,
    cwd: options.cwd,
  });

  const pathAgents = new Map<string, Set<AgentType>>();
  for (const entry of agentServersList) {
    if (!entry.configPath || !existsSync(entry.configPath)) continue;
    let set = pathAgents.get(entry.configPath);
    if (!set) {
      set = new Set<AgentType>();
      pathAgents.set(entry.configPath, set);
    }
    set.add(entry.agentType);
  }

  const scannedPaths: string[] = [];
  const findings: AuditConfigFinding[] = [];
  const virtualFiles: Array<{
    virtualPath: string;
    realPath: string;
    agentTypes: AgentType[];
  }> = [];
  const filesToScan: VirtualFile[] = [];

  let idx = 0;
  for (const [realPath, agentSet] of pathAgents.entries()) {
    scannedPaths.push(realPath);
    const agentTypes = Array.from(agentSet);
    const st = statSync(realPath);
    if (st.size > MAX_SCAN_FILE_BYTES) {
      findings.push({
        ruleId: "ACG-SIZE",
        severity: "warning",
        category: "execution",
        file: realPath,
        configPath: realPath,
        agentTypes,
        span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
        message: `Config file (${st.size} bytes) exceeds maximum scan size (${MAX_SCAN_FILE_BYTES} bytes) and was not inspected.`,
        fingerprint: `size:${realPath}`,
      });
      continue;
    }

    const content = readFileSync(realPath, "utf8");
    const virtualPath = `slot-${idx++}/${syntheticScanFilename(realPath)}`;
    virtualFiles.push({ virtualPath, realPath, agentTypes });
    filesToScan.push({ path: virtualPath, content });

    if (isYamlPath(realPath)) {
      const extracted = extractYamlMcpServersJson(content);
      if (extracted.parseError) {
        findings.push({
          ruleId: "ACG-PARSE",
          severity: "warning",
          category: "execution",
          file: realPath,
          configPath: realPath,
          agentTypes,
          span: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
          message: `YAML config could not be parsed (${extracted.parseError}) for MCP command inspection.`,
          fingerprint: `yaml-parse:${realPath}`,
        });
      } else if (extracted.json) {
        const jsonVirtualPath = `slot-${idx++}/.mcp.json`;
        virtualFiles.push({
          virtualPath: jsonVirtualPath,
          realPath,
          agentTypes,
        });
        filesToScan.push({ path: jsonVirtualPath, content: extracted.json });
      }
    }
  }

  if (filesToScan.length > 0) {
    const scanRes = scanAgentConfigFiles(filesToScan, {
      checkOpsec: options.checkOpsec ?? false,
      failOn,
    });
    const byVirtual = new Map(virtualFiles.map((v) => [v.virtualPath, v]));
    // Track per-virtual-file occurrence index so repeated identical hazards inside one file
    // remain distinct while raw YAML + synthesized JSON scans of the same file deduplicate cleanly.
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
      findings.push({
        ...f,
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
