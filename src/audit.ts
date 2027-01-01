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

function syntheticScanFilename(configPath: string): string {
  const base = basename(configPath).toLowerCase();
  if (base.endsWith(".toml")) return ".codex/config.toml";
  if (base.endsWith(".yaml") || base.endsWith(".yml"))
    return ".claude/config.yaml";
  return ".mcp.json";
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
  }

  if (filesToScan.length > 0) {
    const scanRes = scanAgentConfigFiles(filesToScan, {
      checkOpsec: options.checkOpsec ?? false,
      failOn,
    });
    const byVirtual = new Map(virtualFiles.map((v) => [v.virtualPath, v]));
    for (const f of scanRes.findings) {
      const meta = byVirtual.get(f.file);
      const realPath = meta ? meta.realPath : f.file;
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
