export interface IntegrationsHeader {
  name?: string;
  description?: string;
  source?: {
    kind?: string;
    value?: string;
  };
}

export interface IntegrationsAuthUse {
  id?: string;
  mechanics?: {
    source?: string;
    in?: string;
    headerName?: string;
    scheme?: string;
  };
}

export interface IntegrationsAuthEntry {
  use?: IntegrationsAuthUse[];
}

export interface IntegrationsSurface {
  type?: string;
  url?: string;
  transports?: unknown[];
  slug?: string;
  name?: string;
  docs?: string;
  variables?: Array<{
    name?: string;
    description?: string;
    resolveFrom?: string;
    in?: string;
  }>;
  requiredHeaders?: IntegrationsHeader[];
  auth?: {
    status?: string;
    entries?: IntegrationsAuthEntry[];
  };
}

export interface IntegrationsCredential {
  type?: string;
  label?: string;
}

export interface IntegrationsDoc {
  domain: string;
  description?: string;
  summary?: string;
  credentials?: Record<string, IntegrationsCredential>;
  surfaces?: IntegrationsSurface[];
}

export interface RegistryHeader {
  name: string;
  description?: string;
  isRequired: boolean;
  isSecret: boolean;
}

export interface RegistryRemote {
  type: "streamable-http" | "sse";
  url: string;
  variables?: Record<
    string,
    {
      description?: string;
      isRequired: boolean;
    }
  >;
  headers?: RegistryHeader[];
}

export interface RegistryEntry {
  server: {
    $schema: string;
    name: string;
    title: string;
    description: string;
    version: string;
    websiteUrl: string;
    icons: Array<{ src: string }>;
    remotes: RegistryRemote[];
  };
}

export function isDiscoveryUrl(value: string): boolean;
export function transportType(
  surface: IntegrationsSurface,
): "streamable-http" | "sse" | null;
export function authHeaders(
  surface: IntegrationsSurface,
  credentials?: Record<string, IntegrationsCredential>,
): RegistryHeader[] | undefined;
export function remoteForSurface(
  surface: IntegrationsSurface,
  credentials?: Record<string, IntegrationsCredential>,
): RegistryRemote | null;
export function entriesForDomain(
  doc: IntegrationsDoc | null | undefined,
  apiBase?: string,
): {
  entries: RegistryEntry[];
  remoteCount: number;
  filteredCount: number;
};
