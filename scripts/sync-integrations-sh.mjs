#!/usr/bin/env node

import { realpathSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_API_BASE = "https://integrations.sh";
const DEFAULT_OVERLAY_PATH = "registry.overlay.json";
const DEFAULT_OUT_PATH = "registry.json";
const DEFAULT_CONCURRENCY = 12;
const SERVER_SCHEMA =
  "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json";

// Managed by the HTTP/MCP client transport; emitting them as required headers
// causes `find` to write placeholder values that break the request.
const PROTOCOL_HEADERS = new Set([
  "accept",
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "host",
  "mcp-protocol-version",
  "mcp-session-id",
  "user-agent",
]);

function parseArgs(argv) {
  const options = {
    apiBase: DEFAULT_API_BASE,
    overlayPath: DEFAULT_OVERLAY_PATH,
    outPath: DEFAULT_OUT_PATH,
    concurrency: DEFAULT_CONCURRENCY,
    limit: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--api-base" && next) {
      options.apiBase = next;
      i++;
    } else if (arg === "--overlay" && next) {
      options.overlayPath = next;
      i++;
    } else if (arg === "--out" && next) {
      options.outPath = next;
      i++;
    } else if (arg === "--concurrency" && next) {
      options.concurrency = Number(next);
      i++;
    } else if (arg === "--limit" && next) {
      options.limit = Number(next);
      i++;
    } else if (arg === "--help" || arg === "-h") {
      printHelp();
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!Number.isInteger(options.concurrency) || options.concurrency < 1) {
    throw new Error("--concurrency must be a positive integer");
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  ) {
    throw new Error("--limit must be a positive integer");
  }

  options.apiBase = options.apiBase.replace(/\/+$/, "");
  return options;
}

function printHelp() {
  console.log(`Usage: node scripts/sync-integrations-sh.mjs [options]

Build add-mcp's MCP registry JSON file from integrations.sh surface data.

Options:
  --api-base <url>      integrations.sh API origin (default: ${DEFAULT_API_BASE})
  --overlay <path>      MCP registry entries to merge last (default: ${DEFAULT_OVERLAY_PATH})
  --out <path>          Output registry path (default: ${DEFAULT_OUT_PATH})
  --concurrency <n>     Concurrent /surface fetches (default: ${DEFAULT_CONCURRENCY})
  --limit <n>           Limit domains, useful for local debugging
`);
}

function get(url) {
  return fetch(url, {
    headers: {
      accept: "application/json",
      "user-agent": "add-mcp-registry-sync",
    },
  });
}

async function fetchJson(url) {
  const response = await get(url);
  if (!response.ok) {
    throw new Error(`GET ${url} failed with HTTP ${response.status}`);
  }
  return response.json();
}

// integrations.sh answers 400 or 404 for a domain it has no surface document for. Any other failure (rate limit,
// outage) aborts the sync, so a partial fetch never writes a registry missing the servers it could not reach.
async function fetchSurface(apiBase, domain) {
  const url = `${apiBase}/api/${encodeURIComponent(domain)}/surface`;
  const response = await get(url);
  if (response.status === 400 || response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`GET ${url} failed with HTTP ${response.status}`);
  }
  return response.json();
}

function normalizeText(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(value, max) {
  const text = normalizeText(value);
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}...`;
}

function isValidHttpsUrl(value) {
  if (typeof value !== "string" || /[<>]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

function hasCredentialQuery(value) {
  const url = new URL(value);
  for (const [key, rawValue] of url.searchParams.entries()) {
    const queryValue = rawValue.trim();
    if (/^(auth|k|key|token|secret|subscription-key|api[-_]?key)$/i.test(key)) {
      return true;
    }
    if (/^[a-z0-9._-]{32,}$/i.test(queryValue)) {
      return true;
    }
  }
  return false;
}

function isDiscoveryUrl(value) {
  const url = new URL(value);
  const pathname = url.pathname.toLowerCase();
  return pathname === "/.well-known" || pathname.startsWith("/.well-known/");
}

function isProtocolHeader(name) {
  return PROTOCOL_HEADERS.has(name.trim().toLowerCase());
}

function reverseDomain(domain) {
  return domain
    .toLowerCase()
    .split(".")
    .filter(Boolean)
    .reverse()
    .map((part) => part.replace(/[^a-z0-9-]/g, "-").replace(/-+/g, "-"))
    .filter(Boolean)
    .join(".");
}

function slugify(value, fallback = "mcp") {
  const slug = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  return slug || fallback;
}

function titleFromSurface(surface, domain) {
  const cleaned = normalizeText(surface.name)
    .replace(/\bmodel context protocol\b/gi, "MCP")
    .replace(/\s*\((remote|local[^)]*)\)/gi, "")
    .replace(/\bremote\s+mcp\s+server\b/gi, "")
    .replace(/\bmcp\b/gi, "")
    .replace(/\bserver\b/gi, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s*[-–—]\s*$/g, "")
    .trim();
  if (cleaned.length > 1) return cleaned;
  const [label] = domain.split(".");
  return label
    ? label.charAt(0).toUpperCase() + label.slice(1)
    : normalizeText(surface.name) || "MCP Server";
}

function transportType(surface) {
  if (!Array.isArray(surface.transports) || surface.transports.length === 0) {
    return "streamable-http";
  }
  const transports = surface.transports
    .filter((transport) => typeof transport === "string")
    .map((transport) => transport.trim().toLowerCase())
    .filter(Boolean);
  if (transports.length === 0) return "streamable-http";
  // Prefer Streamable HTTP when a surface advertises both: SSE endpoints often
  // live on a separate path and return 405 on GET against the main URL.
  if (transports.includes("streamable-http")) return "streamable-http";
  if (transports.includes("sse")) return "sse";
  return null;
}

function placeholdersFromUrl(url) {
  const placeholders = new Set();
  for (const match of url.matchAll(/\{([^}]+)\}/g)) {
    const name = match[1]?.trim();
    if (name) placeholders.add(name);
  }
  return placeholders;
}

function remoteVariables(surface) {
  const placeholders = placeholdersFromUrl(surface.url);
  const variables = new Map();

  for (const variable of Array.isArray(surface.variables)
    ? surface.variables
    : []) {
    if (!variable?.name) continue;
    variables.set(variable.name, {
      description: variable.description || variable.resolveFrom,
      isRequired: placeholders.has(variable.name) || variable.in === "url",
    });
  }

  for (const placeholder of placeholders) {
    if (!variables.has(placeholder)) {
      variables.set(placeholder, {
        description: `Value for {${placeholder}}.`,
        isRequired: true,
      });
    }
  }

  return variables.size > 0 ? Object.fromEntries(variables) : undefined;
}

function httpHeadersForAuthEntry(entry, credentials) {
  const headers = [];
  for (const use of Array.isArray(entry?.use) ? entry.use : []) {
    const mechanics = use?.mechanics;
    if (
      mechanics?.source !== "http" ||
      (mechanics.in && mechanics.in !== "header") ||
      typeof mechanics.headerName !== "string"
    ) {
      continue;
    }
    const headerName = mechanics.headerName.trim();
    if (!headerName || isProtocolHeader(headerName)) continue;
    const credential = credentials?.[use.id];
    const label = credential?.label || use.id || headerName;
    const scheme = mechanics.scheme ? `${mechanics.scheme} ` : "";
    headers.push({
      name: headerName,
      description: `${label}. Use ${scheme}<token>.`,
      isRequired: true,
      isSecret: true,
    });
  }
  return headers;
}

function authHeaders(surface, credentials) {
  const headers = new Map();

  for (const header of Array.isArray(surface.requiredHeaders)
    ? surface.requiredHeaders
    : []) {
    if (typeof header?.name !== "string") continue;
    const headerName = header.name.trim();
    // Static headers have fixed values that add-mcp cannot prefill, and
    // protocol headers belong to the MCP client transport.
    if (
      !headerName ||
      header.source?.kind === "static" ||
      isProtocolHeader(headerName)
    ) {
      continue;
    }
    headers.set(headerName.toLowerCase(), {
      name: headerName,
      description: header.description,
      isRequired: true,
      isSecret: header.source?.kind === "env",
    });
  }

  if (surface.auth?.status !== "required") {
    return headers.size > 0 ? [...headers.values()] : undefined;
  }

  // `auth.entries` lists alternative auth paths; each entry's `use` array lists
  // the credentials required together for that path. When any path uses OAuth
  // (`well-known`), skip static auth headers so clients can run OAuth without
  // a placeholder header blocking it.
  const entries = Array.isArray(surface.auth.entries)
    ? surface.auth.entries
    : [];
  const hasOAuthAlternative = entries.some(
    (entry) =>
      Array.isArray(entry?.use) &&
      entry.use.length > 0 &&
      entry.use.every((use) => use?.mechanics?.source === "well-known"),
  );

  if (!hasOAuthAlternative) {
    const candidateGroups = entries
      .map((entry) => httpHeadersForAuthEntry(entry, credentials))
      .filter((group) => group.length > 0);
    const chosenGroup =
      candidateGroups.find((group) =>
        group.some((header) => header.name.toLowerCase() === "authorization"),
      ) ?? candidateGroups[0];
    for (const header of chosenGroup ?? []) {
      headers.set(header.name.toLowerCase(), header);
    }
  }

  return headers.size > 0 ? [...headers.values()] : undefined;
}

function remoteForSurface(surface, credentials) {
  if (
    !isValidHttpsUrl(surface.url) ||
    hasCredentialQuery(surface.url) ||
    isDiscoveryUrl(surface.url)
  ) {
    return null;
  }

  const type = transportType(surface);
  if (!type) return null;

  const variables = remoteVariables(surface);
  const headers = authHeaders(surface, credentials);

  return {
    type,
    url: surface.url,
    ...(variables ? { variables } : {}),
    ...(headers ? { headers } : {}),
  };
}

function entryForSurface(doc, surface, installableCount, apiBase, remote) {
  const resolvedRemote = remote ?? remoteForSurface(surface, doc.credentials);
  if (!resolvedRemote) return null;

  const title = titleFromSurface(surface, doc.domain);
  const nameSuffix =
    installableCount === 1 ? "mcp" : slugify(surface.slug || surface.name);
  const serverName = `${reverseDomain(doc.domain)}/${nameSuffix}`;
  const description =
    doc.description ||
    doc.summary ||
    `${title} MCP server discovered by integrations.sh.`;
  const surfacePage = `${apiBase}/${encodeURIComponent(doc.domain)}/${encodeURIComponent(surface.slug || "mcp")}/`;

  return {
    server: {
      $schema: SERVER_SCHEMA,
      name: serverName,
      title,
      description: truncate(description, 500),
      version: "1.0.0",
      websiteUrl: isValidHttpsUrl(surface.docs) ? surface.docs : surfacePage,
      icons: [
        {
          src: `${apiBase}/logo/${encodeURIComponent(doc.domain)}`,
        },
      ],
      remotes: [resolvedRemote],
    },
  };
}

function entriesForDomain(doc, apiBase = DEFAULT_API_BASE) {
  const remoteSurfaces = (doc?.surfaces || []).filter(
    (surface) =>
      surface?.type === "mcp" &&
      typeof surface.url === "string" &&
      surface.url.startsWith("https://"),
  );
  const installable = remoteSurfaces
    .map((surface) => ({
      surface,
      remote: remoteForSurface(surface, doc.credentials),
    }))
    .filter(({ remote }) => remote !== null);

  return {
    entries: installable.map(({ surface, remote }) =>
      entryForSurface(doc, surface, installable.length, apiBase, remote),
    ),
    remoteCount: remoteSurfaces.length,
    filteredCount: remoteSurfaces.length - installable.length,
  };
}

async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const index = cursor++;
        results[index] = await fn(items[index], index);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

async function readOverlay(filePath) {
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error(`Overlay must be an array: ${filePath}`);
  }
  return parsed;
}

function installTargets(server) {
  return [
    ...(server.remotes ?? []).map((remote) => remote.url),
    ...(server.packages ?? []).map((pkg) => pkg.identifier),
  ];
}

// An overlay entry owns its install targets: a generated entry with the same URL or package under another name would
// list the server twice in `find`.
function mergeEntries(generated, overlay) {
  const pinned = new Set(
    overlay.flatMap((entry) => installTargets(entry.server)),
  );
  const byName = new Map();
  for (const entry of generated) {
    if (installTargets(entry.server).some((target) => pinned.has(target))) {
      continue;
    }
    byName.set(entry.server.name, entry);
  }
  for (const entry of overlay) {
    if (entry?.server?.name) byName.set(entry.server.name, entry);
  }
  return [...byName.values()].sort((a, b) => {
    const titleDiff = (a.server.title || "").localeCompare(
      b.server.title || "",
      undefined,
      { sensitivity: "base" },
    );
    if (titleDiff !== 0) return titleDiff;
    return (a.server.name || "").localeCompare(b.server.name || "", undefined, {
      sensitivity: "base",
    });
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const catalog = await fetchJson(`${options.apiBase}/api.json`);
  // Every catalog domain, whatever kind it is listed under: a domain listed only as openapi or graphql can still
  // publish an MCP surface.
  const domains = [
    ...new Set(
      (catalog.data || [])
        .filter((item) => item?.domain)
        .map((item) => item.domain),
    ),
  ].slice(0, options.limit);

  let skipped = 0;
  let filtered = 0;
  const generatedGroups = await mapConcurrent(
    domains,
    options.concurrency,
    async (domain) => {
      const doc = await fetchSurface(options.apiBase, domain);
      const { entries, remoteCount, filteredCount } = entriesForDomain(
        doc,
        options.apiBase,
      );
      filtered += filteredCount;
      if (remoteCount === 0) {
        skipped++;
      }
      return entries;
    },
  );

  const generated = generatedGroups.flat();
  const overlay = await readOverlay(options.overlayPath);
  const merged = mergeEntries(generated, overlay);

  await mkdir(path.dirname(options.outPath), { recursive: true });
  await writeFile(options.outPath, `${JSON.stringify(merged, null, 2)}\n`);

  console.log(
    `Wrote ${merged.length} servers to ${options.outPath} (${domains.length} domains probed, ${skipped} without a remote MCP surface, ${filtered} filtered, ${generated.length} integrations.sh entries, ${overlay.length} overlay).`,
  );
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  if (path.resolve(entry) === selfPath) return true;
  try {
    return realpathSync(entry) === realpathSync(selfPath);
  } catch {
    return false;
  }
}

export {
  authHeaders,
  entriesForDomain,
  isDiscoveryUrl,
  remoteForSurface,
  transportType,
};

if (isMainModule()) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
