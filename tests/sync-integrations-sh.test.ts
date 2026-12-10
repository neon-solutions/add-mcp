#!/usr/bin/env tsx

import assert from "node:assert";
import {
  authHeaders,
  entriesForDomain,
  isDiscoveryUrl,
  remoteForSurface,
  transportType,
} from "../scripts/sync-integrations-sh.mjs";
import { buildInstallPlanForEntry, toEntry } from "../src/find.js";

let passed = 0;
let failed = 0;
let testChain = Promise.resolve();

function test(name: string, fn: () => void | Promise<void>) {
  testChain = testChain
    .then(fn)
    .then(() => {
      console.log(`✓ ${name}`);
      passed++;
    })
    .catch((err: unknown) => {
      console.log(`✗ ${name}`);
      console.error(`  ${err instanceof Error ? err.message : String(err)}`);
      failed++;
    });
}

test("transportType prefers streamable-http when both streamable-http and sse are listed", () => {
  assert.strictEqual(
    transportType({ transports: ["streamable-http", "sse"] }),
    "streamable-http",
  );
  assert.strictEqual(
    transportType({ transports: ["sse", "streamable-http"] }),
    "streamable-http",
  );
});

test("transportType keeps sse when only sse is listed and defaults empty transports to streamable-http", () => {
  assert.strictEqual(transportType({ transports: ["sse"] }), "sse");
  assert.strictEqual(transportType({ transports: [] }), "streamable-http");
  assert.strictEqual(transportType({}), "streamable-http");
});

test("transportType rejects unsupported transports such as webmcp", () => {
  assert.strictEqual(transportType({ transports: ["webmcp"] }), null);
  assert.strictEqual(
    remoteForSurface({
      type: "mcp",
      url: "https://dmfam.org",
      transports: ["webmcp"],
    }),
    null,
  );
});

test("ai.windsor/mcp resolves to streamable-http instead of sse", async () => {
  const { entries, filteredCount } = entriesForDomain({
    domain: "windsor.ai",
    description: "Windsor.ai marketing data integration platform.",
    surfaces: [
      {
        type: "mcp",
        url: "https://mcp.windsor.ai/",
        transports: ["streamable-http", "sse"],
        slug: "windsor-mcp",
        name: "Windsor MCP Server",
        docs: "https://mcp.windsor.ai/docs",
        auth: {
          status: "required",
          entries: [
            {
              use: [
                {
                  id: "windsor_mcp_oauth",
                  mechanics: { source: "well-known" },
                },
              ],
            },
          ],
        },
      },
    ],
  });

  assert.strictEqual(filteredCount, 0);
  assert.strictEqual(entries.length, 1);
  const entry = entries[0]!;
  assert.strictEqual(entry.server.name, "ai.windsor/mcp");
  assert.strictEqual(entry.server.remotes[0]?.type, "streamable-http");
  assert.strictEqual(entry.server.remotes[0]?.headers, undefined);

  const findEntry = toEntry(entry);
  assert.ok(findEntry);
  const plan = await buildInstallPlanForEntry(findEntry, { yes: true });
  assert.strictEqual(plan?.transport, "http");
  assert.strictEqual(plan?.headers, undefined);
});

test("trade.quote/mcp drops static protocol requiredHeaders so find writes no placeholders", async () => {
  const { entries } = entriesForDomain({
    domain: "quote.trade",
    description: "Quote.Trade hosted MCP server.",
    surfaces: [
      {
        type: "mcp",
        url: "https://quote.trade/mcp",
        transports: ["streamable-http"],
        slug: "quote-trade-hosted-mcp",
        name: "Quote.Trade hosted MCP",
        docs: "https://quote.trade/for-agents/",
        auth: { status: "none" },
        requiredHeaders: [
          {
            name: "Content-Type",
            source: { kind: "static", value: "application/json" },
          },
          {
            name: "Accept",
            source: {
              kind: "static",
              value: "application/json, text/event-stream",
            },
          },
          {
            name: "MCP-Protocol-Version",
            source: { kind: "static", value: "2025-06-18" },
          },
        ],
      },
    ],
  });

  assert.strictEqual(entries.length, 1);
  const entry = entries[0]!;
  assert.strictEqual(entry.server.name, "trade.quote/mcp");
  assert.strictEqual(entry.server.remotes[0]?.headers, undefined);

  const findEntry = toEntry(entry);
  assert.ok(findEntry);
  const plan = await buildInstallPlanForEntry(findEntry, { yes: true });
  assert.strictEqual(plan?.headers, undefined);
});

test("authHeaders drops static headers and protocol headers but preserves non-static custom headers", () => {
  const headers = authHeaders({
    requiredHeaders: [
      {
        name: "enable-write",
        source: { kind: "static", value: "true" },
        description: "Optional write flag.",
      },
      {
        name: "Accept",
        source: { kind: "env" },
        description: "Protocol header.",
      },
      {
        name: "MCP-Session-Id",
        source: { kind: "env" },
        description: "Session header.",
      },
      {
        name: "X-Workspace-Id",
        source: { kind: "env" },
        description: "Workspace ID.",
      },
    ],
    auth: { status: "none" },
  });

  assert.deepStrictEqual(headers, [
    {
      name: "X-Workspace-Id",
      description: "Workspace ID.",
      isRequired: true,
      isSecret: true,
    },
  ]);
});

test("com.context7/context7 omits Authorization when OAuth well-known is an alternative auth path", async () => {
  const { entries } = entriesForDomain({
    domain: "context7.com",
    description: "Context7 documentation MCP server.",
    credentials: {
      apiKey: { type: "api_key", label: "Context7 API key" },
      oauth: { type: "oauth2", label: "OAuth 2.0" },
    },
    surfaces: [
      {
        type: "mcp",
        url: "https://mcp.context7.com/mcp",
        transports: ["streamable-http"],
        slug: "context7",
        name: "Context7 MCP Server",
        docs: "https://context7.com/docs/resources/all-clients",
        auth: {
          status: "required",
          entries: [
            {
              use: [
                {
                  id: "apiKey",
                  mechanics: {
                    source: "http",
                    in: "header",
                    headerName: "Authorization",
                    scheme: "Bearer",
                  },
                },
              ],
            },
            {
              use: [
                {
                  id: "oauth",
                  mechanics: { source: "well-known" },
                },
              ],
            },
          ],
        },
      },
    ],
  });

  assert.strictEqual(entries.length, 1);
  const entry = entries[0]!;
  assert.strictEqual(entry.server.remotes[0]?.headers, undefined);

  const findEntry = toEntry(entry);
  assert.ok(findEntry);
  const plan = await buildInstallPlanForEntry(findEntry, { yes: true });
  assert.strictEqual(plan?.headers, undefined);
});

test("authHeaders keeps Authorization when well-known and HTTP header are combined in the same auth entry", () => {
  const headers = authHeaders(
    {
      auth: {
        status: "required",
        entries: [
          {
            use: [
              { id: "oauth", mechanics: { source: "well-known" } },
              {
                id: "apiKey",
                mechanics: {
                  source: "http",
                  in: "header",
                  headerName: "Authorization",
                  scheme: "Bearer",
                },
              },
            ],
          },
          { use: [] },
        ],
      },
    },
    { apiKey: { label: "API Key" } },
  );

  assert.deepStrictEqual(headers, [
    {
      name: "Authorization",
      description: "API Key. Use Bearer <token>.",
      isRequired: true,
      isSecret: true,
    },
  ]);
});

test("authHeaders picks one alternative when multiple HTTP-header auth entries exist and keeps multi-header single entries", () => {
  const alternativeHeaders = authHeaders(
    {
      auth: {
        status: "required",
        entries: [
          {
            use: [
              {
                id: "key",
                mechanics: {
                  source: "http",
                  in: "header",
                  headerName: "X-Custom-Key",
                },
              },
            ],
          },
          {
            use: [
              {
                id: "token",
                mechanics: {
                  source: "http",
                  in: "header",
                  headerName: "Authorization",
                  scheme: "Bearer",
                },
              },
            ],
          },
        ],
      },
    },
    { token: { label: "API token" } },
  );

  assert.deepStrictEqual(alternativeHeaders, [
    {
      name: "Authorization",
      description: "API token. Use Bearer <token>.",
      isRequired: true,
      isSecret: true,
    },
  ]);

  const compoundHeaders = authHeaders(
    {
      auth: {
        status: "required",
        entries: [
          {
            use: [
              {
                id: "auth_id",
                mechanics: {
                  source: "http",
                  in: "header",
                  headerName: "Auth-ID",
                },
              },
              {
                id: "auth_token",
                mechanics: {
                  source: "http",
                  in: "header",
                  headerName: "Auth-Token",
                },
              },
            ],
          },
        ],
      },
    },
    {
      auth_id: { label: "Auth ID" },
      auth_token: { label: "Auth Token" },
    },
  );

  assert.deepStrictEqual(
    compoundHeaders?.map((header) => header.name),
    ["Auth-ID", "Auth-Token"],
  );
});

test("isDiscoveryUrl and entriesForDomain filter out .well-known metadata documents before naming", () => {
  assert.strictEqual(
    isDiscoveryUrl("https://lobehub.com/.well-known/mcp/server-card.json"),
    true,
  );
  assert.strictEqual(
    isDiscoveryUrl("https://pinecone.io/.well-known/mcp"),
    true,
  );
  assert.strictEqual(isDiscoveryUrl("https://pinecone.io/mcp"), false);

  const { entries, remoteCount, filteredCount } = entriesForDomain({
    domain: "pinecone.io",
    description: "Pinecone vector database.",
    surfaces: [
      {
        type: "mcp",
        slug: "pinecone-stdio",
        name: "Pinecone Stdio",
      },
      {
        type: "mcp",
        url: "https://www.pinecone.io/.well-known/mcp",
        transports: ["streamable-http"],
        slug: "pinecone-card",
        name: "Pinecone Card",
      },
      {
        type: "mcp",
        url: "https://pinecone.io/mcp",
        transports: ["streamable-http"],
        slug: "pinecone-mcp",
        name: "Pinecone MCP",
      },
    ],
  });

  assert.strictEqual(remoteCount, 2);
  assert.strictEqual(filteredCount, 1);
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0]?.server.name, "io.pinecone/mcp");
  assert.strictEqual(
    entries[0]?.server.remotes[0]?.url,
    "https://pinecone.io/mcp",
  );
});

test("remoteForSurface continues to reject credential query params and template angle brackets", () => {
  assert.strictEqual(
    remoteForSurface({
      type: "mcp",
      url: "https://example.com/mcp?token=abc123",
    }),
    null,
  );
  assert.strictEqual(
    remoteForSurface({
      type: "mcp",
      url: "https://glama.ai/endpoints/<your-connection-profile>/mcp",
    }),
    null,
  );
});

testChain.then(() => {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
});
