#!/usr/bin/env tsx

/**
 * Unit tests for removeServerFromConfig across JSON, YAML, and TOML formats.
 *
 * Run with: npx tsx --import ./tests/home-sandbox.mjs tests/formats-remove.test.ts
 */

import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as jsonc from "jsonc-parser";
import yaml from "js-yaml";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import {
  readConfig,
  removeServerFromConfig,
  writeConfig,
} from "../src/formats/index.js";

// smol-toml tables have no prototype, and deepStrictEqual compares prototypes.
const TOML = {
  parse: (text: string) => structuredClone(parseToml(text)),
  stringify: stringifyToml,
};

let passed = 0;
let failed = 0;
let tempDirs: string[] = [];

function test(name: string, fn: () => void) {
  try {
    fn();
    console.log(`✓ ${name}`);
    passed++;
  } catch (err) {
    console.log(`✗ ${name}`);
    console.error(`  ${(err as Error).message}`);
    failed++;
  }
}

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "add-mcp-formats-remove-test-"));
  tempDirs.push(dir);
  return dir;
}

function cleanup() {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
  tempDirs = [];
}

// ── JSON removal ─────────────────────────────────────────────────────────

test("JSON: removes server key, preserves other keys", () => {
  const dir = createTempDir();
  const filePath = join(dir, "mcp.json");
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        mcpServers: {
          neon: { url: "https://mcp.neon.tech/mcp" },
          github: { command: "npx", args: ["-y", "mcp-server-github"] },
        },
      },
      null,
      2,
    ),
  );

  removeServerFromConfig(filePath, "json", "mcpServers", "neon");

  const content = readFileSync(filePath, "utf-8");
  const parsed = JSON.parse(content);
  assert.strictEqual(parsed.mcpServers.neon, undefined);
  assert.ok(parsed.mcpServers.github);
  assert.strictEqual(parsed.mcpServers.github.command, "npx");
});

test("JSON: removing last server leaves empty servers object", () => {
  const dir = createTempDir();
  const filePath = join(dir, "mcp.json");
  writeFileSync(
    filePath,
    JSON.stringify(
      {
        mcpServers: {
          neon: { url: "https://mcp.neon.tech/mcp" },
        },
      },
      null,
      2,
    ),
  );

  removeServerFromConfig(filePath, "json", "mcpServers", "neon");

  const content = readFileSync(filePath, "utf-8");
  const parsed = JSON.parse(content);
  assert.deepStrictEqual(parsed.mcpServers, {});
});

test("JSON: preserves comments in JSONC files", () => {
  const dir = createTempDir();
  const filePath = join(dir, "mcp.json");
  const jsoncContent = `{
  // This is a comment
  "mcpServers": {
    "neon": { "url": "https://mcp.neon.tech/mcp" },
    "github": { "url": "https://github.com/mcp" }
  }
}`;
  writeFileSync(filePath, jsoncContent);

  removeServerFromConfig(filePath, "json", "mcpServers", "neon");

  const content = readFileSync(filePath, "utf-8");
  assert.ok(
    content.includes("// This is a comment"),
    "Comment should be preserved",
  );
  const parsed = jsonc.parse(content);
  assert.strictEqual(parsed.mcpServers.neon, undefined);
  assert.ok(parsed.mcpServers.github);
});

test("JSON: no-op on nonexistent file", () => {
  const dir = createTempDir();
  const filePath = join(dir, "nonexistent.json");
  // Should not throw
  removeServerFromConfig(filePath, "json", "mcpServers", "neon");
});

test("JSON: no-op when server name not found", () => {
  const dir = createTempDir();
  const filePath = join(dir, "mcp.json");
  const original = JSON.stringify(
    { mcpServers: { github: { url: "https://github.com/mcp" } } },
    null,
    2,
  );
  writeFileSync(filePath, original);

  removeServerFromConfig(filePath, "json", "mcpServers", "neon");

  const content = readFileSync(filePath, "utf-8");
  const parsed = JSON.parse(content);
  assert.ok(parsed.mcpServers.github);
});

// ── YAML removal ─────────────────────────────────────────────────────────

test("YAML: removes server key from nested config", () => {
  const dir = createTempDir();
  const filePath = join(dir, "config.yaml");
  const yamlContent = yaml.dump({
    extensions: {
      neon: {
        name: "neon",
        type: "streamable_http",
        uri: "https://mcp.neon.tech/mcp",
      },
      github: {
        name: "github",
        type: "stdio",
        cmd: "npx",
      },
    },
  });
  writeFileSync(filePath, yamlContent);

  removeServerFromConfig(filePath, "yaml", "extensions", "neon");

  const content = readFileSync(filePath, "utf-8");
  const parsed = yaml.load(content) as Record<string, unknown>;
  const extensions = parsed.extensions as Record<string, unknown>;
  assert.strictEqual(extensions.neon, undefined);
  assert.ok(extensions.github);
});

test("removeServerFromConfig - YAML refuses aliased and merged server maps", () => {
  for (const original of [
    "shared: &servers\n  drop:\n    cmd: b\nextensions: *servers\n",
    "shared: &servers\n  drop:\n    cmd: b\nextensions:\n  <<: *servers\n",
    "defaults: &defaults\n  extensions:\n    drop:\n      cmd: b\n<<: *defaults\n",
  ]) {
    const filePath = join(createTempDir(), "config.yaml");
    writeFileSync(filePath, original);

    assert.throws(
      () => removeServerFromConfig(filePath, "yaml", "extensions", "drop"),
      /YAML alias or merge key/,
    );
    assert.strictEqual(readFileSync(filePath, "utf-8"), original);
  }
});

test("writeConfig - YAML leaves existing values as written", () => {
  const filePath = join(createTempDir(), "config.yaml");
  writeFileSync(
    filePath,
    "extensions:\n  existing:\n    args: [server.js, yes]\n    envs:\n      FEATURE: off\n",
  );

  writeConfig(
    filePath,
    { extensions: { added: { envs: { MODE: "on" } } } },
    "yaml",
    "extensions",
  );

  const content = readFileSync(filePath, "utf-8");
  assert.match(
    content,
    /args: \[ server\.js, yes \]|args: \[server\.js, yes\]/,
  );
  assert.match(content, /FEATURE: off/);
  assert.match(content, /MODE: on/);
  assert.deepStrictEqual(readConfig(filePath, "yaml"), {
    extensions: {
      existing: { args: ["server.js", "yes"], envs: { FEATURE: "off" } },
      added: { envs: { MODE: "on" } },
    },
  });
});

test("writeConfig and removeServerFromConfig - YAML keep CRLF line endings", () => {
  for (const format of ["yaml", "yaml-1.1"] as const) {
    const filePath = join(createTempDir(), "config.yaml");
    writeFileSync(filePath, "# top\r\nmcp_servers: {}\r\nmodel: x\r\n");

    writeConfig(
      filePath,
      { mcp_servers: { remote: { url: "https://mcp.example.com/mcp" } } },
      format,
      "mcp_servers",
    );
    assert.strictEqual(
      readFileSync(filePath, "utf-8"),
      "# top\r\nmcp_servers:\r\n  remote:\r\n    url: https://mcp.example.com/mcp\r\nmodel: x\r\n",
    );

    removeServerFromConfig(filePath, format, "mcp_servers", "remote");
    assert.strictEqual(
      readFileSync(filePath, "utf-8"),
      "# top\r\nmcp_servers: {}\r\nmodel: x\r\n",
    );
  }
});

test("removeServerFromConfig - YAML keeps comments", () => {
  const dir = createTempDir();
  const filePath = join(dir, "config.yaml");
  writeFileSync(
    filePath,
    [
      "# top comment",
      "mcp_servers:",
      "  keep: # stays",
      "    url: https://keep.example.com/mcp",
      "  drop:",
      "    url: https://drop.example.com/mcp",
      "",
    ].join("\n"),
  );

  removeServerFromConfig(filePath, "yaml", "mcp_servers", "drop");

  const content = readFileSync(filePath, "utf-8");
  assert.match(content, /^# top comment$/m);
  assert.match(content, /# stays/);
  const parsed = yaml.load(content) as Record<string, unknown>;
  assert.deepStrictEqual(parsed.mcp_servers, {
    keep: { url: "https://keep.example.com/mcp" },
  });
});

function yamlEdit(source: string, edit: (filePath: string) => void): string {
  const filePath = join(createTempDir(), "config.yaml");
  writeFileSync(filePath, source);
  edit(filePath);
  return readFileSync(filePath, "utf-8");
}

const addRemote =
  (format: "yaml" | "yaml-1.1", name = "remote") =>
  (filePath: string) =>
    writeConfig(
      filePath,
      { mcp_servers: { [name]: { url: "https://mcp.example.com/mcp" } } },
      format,
      "mcp_servers",
    );

test("writeConfig - YAML adds the server map before a document end marker", () => {
  for (const format of ["yaml", "yaml-1.1"] as const) {
    assert.strictEqual(
      yamlEdit("model: gpt-4\n...\n# after\n", addRemote(format)),
      "model: gpt-4\nmcp_servers:\n  remote:\n    url: https://mcp.example.com/mcp\n...\n# after\n",
    );
    assert.strictEqual(
      yamlEdit("model: gpt-4\n... # end", addRemote(format)),
      "model: gpt-4\nmcp_servers:\n  remote:\n    url: https://mcp.example.com/mcp\n... # end",
    );
  }
});

test("writeConfig - YAML fills an empty server map written on the next line", () => {
  for (const format of ["yaml", "yaml-1.1"] as const) {
    for (const empty of ["{}", "~", "null", "{ } # empty"]) {
      assert.strictEqual(
        yamlEdit(
          `mcp_servers:\n  # servers\n  ${empty}\nmodel: x\n`,
          addRemote(format),
        ),
        `mcp_servers:\n  # servers\n${
          empty.includes("#") ? "  # empty\n" : ""
        }  remote:\n    url: https://mcp.example.com/mcp\nmodel: x\n`,
      );
    }
  }
});

test("writeConfig - YAML refuses an empty server map with an anchor or tag", () => {
  for (const source of [
    "mcp_servers:\n  &x {}\nother: *x\n",
    "mcp_servers:\n  &x\n  {}\nother: *x\n",
    "mcp_servers: &x {}\nother: *x\n",
    "mcp_servers:\n  !!map {}\n",
  ]) {
    const filePath = join(createTempDir(), "config.yaml");
    writeFileSync(filePath, source);
    assert.throws(
      () => addRemote("yaml")(filePath),
      /mcp_servers in .* uses a YAML anchor or tag, which add-mcp does not edit/,
    );
    assert.strictEqual(readFileSync(filePath, "utf-8"), source);
  }
});

test("writeConfig and removeServerFromConfig - YAML 1.1 prefer a quoted key over an unquoted boolean one", () => {
  const unquoted = "  on:\n    url: https://true.example/mcp\n";
  const quoted = '  "on":\n    url: https://old.example/mcp\n';
  const replaced = '  "on":\n    url: https://mcp.example.com/mcp\n';
  for (const [source, installed] of [
    [
      `mcp_servers:\n${unquoted}${quoted}`,
      `mcp_servers:\n${unquoted}${replaced}`,
    ],
    [
      `mcp_servers:\n${quoted}${unquoted}`,
      `mcp_servers:\n${replaced}${unquoted}`,
    ],
  ] as const) {
    assert.strictEqual(
      yamlEdit(source, addRemote("yaml-1.1", "on")),
      installed,
    );
    assert.strictEqual(
      yamlEdit(source, (filePath) =>
        removeServerFromConfig(filePath, "yaml-1.1", "mcp_servers", "on"),
      ),
      `mcp_servers:\n${unquoted}`,
    );
  }
});

test("writeConfig and removeServerFromConfig - YAML 1.1 match unquoted boolean keys", () => {
  for (const key of ["on", "yes", "no", "off"]) {
    const source = `mcp_servers:\n  ${key}:\n    url: https://old.example.com/mcp\n  keep:\n    url: https://keep.example.com/mcp\n`;
    assert.strictEqual(
      yamlEdit(source, addRemote("yaml-1.1", key)),
      `mcp_servers:\n  "${key}":\n    url: https://mcp.example.com/mcp\n  keep:\n    url: https://keep.example.com/mcp\n`,
    );
    assert.strictEqual(
      yamlEdit(source, (filePath) =>
        removeServerFromConfig(filePath, "yaml-1.1", "mcp_servers", key),
      ),
      "mcp_servers:\n  keep:\n    url: https://keep.example.com/mcp\n",
    );
  }
  assert.strictEqual(
    yamlEdit(
      "mcp_servers:\n  1:\n    url: https://old.example.com/mcp\n",
      (filePath) =>
        removeServerFromConfig(filePath, "yaml", "mcp_servers", "1"),
    ),
    "mcp_servers: {}\n",
  );
  // `list` reports `on:` as `true`, so that name removes it too.
  assert.strictEqual(
    yamlEdit(
      "mcp_servers:\n  on:\n    url: https://old.example.com/mcp\n",
      (filePath) =>
        removeServerFromConfig(filePath, "yaml-1.1", "mcp_servers", "true"),
    ),
    "mcp_servers: {}\n",
  );
});

test("removeServerFromConfig - YAML keeps the server map's comments above {} when the last server goes", () => {
  for (const format of ["yaml", "yaml-1.1"] as const) {
    const remove = (filePath: string) =>
      removeServerFromConfig(filePath, format, "mcp_servers", "keep");
    assert.strictEqual(
      yamlEdit(
        "mcp_servers:\n  # my comment\n  keep:\n    url: https://k.example\n",
        remove,
      ),
      "mcp_servers:\n  # my comment\n  {}\n",
    );
    assert.strictEqual(
      yamlEdit(
        "mcp_servers:\n  keep:\n    url: https://k.example\n\n  # trailing\n# top level\nother: 1\n",
        remove,
      ),
      "mcp_servers:\n\n  # trailing\n  {}\n# top level\nother: 1\n",
    );
    assert.strictEqual(
      yamlEdit(
        "mcp_servers:\n  keep:\n    url: https://k.example\n# top level\nother: 1\n",
        remove,
      ),
      "mcp_servers: {}\n# top level\nother: 1\n",
    );
    const emptied = yamlEdit(
      "mcp_servers:\n  # my comment\n  keep:\n    url: https://k.example\n",
      remove,
    );
    assert.strictEqual(
      yamlEdit(emptied, addRemote(format)),
      "mcp_servers:\n  # my comment\n  remote:\n    url: https://mcp.example.com/mcp\n",
    );
  }
});

test("YAML: no-op on nonexistent file", () => {
  const dir = createTempDir();
  const filePath = join(dir, "nonexistent.yaml");
  removeServerFromConfig(filePath, "yaml", "extensions", "neon");
});

// ── TOML removal ─────────────────────────────────────────────────────────

test("TOML: removes server key from nested config", () => {
  const dir = createTempDir();
  const filePath = join(dir, "config.toml");
  const tomlContent = TOML.stringify({
    mcp_servers: {
      neon: { type: "http", url: "https://mcp.neon.tech/mcp" },
      github: { command: "npx", args: ["-y", "mcp-server-github"] },
    },
  });
  writeFileSync(filePath, tomlContent);

  removeServerFromConfig(filePath, "toml", "mcp_servers", "neon");

  const content = readFileSync(filePath, "utf-8");
  const parsed = TOML.parse(content);
  assert.strictEqual(
    (parsed.mcp_servers as Record<string, unknown>).neon,
    undefined,
  );
  assert.ok((parsed.mcp_servers as Record<string, unknown>).github);
});

test("TOML: no-op on nonexistent file", () => {
  const dir = createTempDir();
  const filePath = join(dir, "nonexistent.toml");
  removeServerFromConfig(filePath, "toml", "mcp_servers", "neon");
});

// ── YAML diagnostics ─────────────────────────────────────────────────────

const SECRET = "sk-other-credential";

function assertYamlErrorHidesSecret(source: string, expected: string) {
  for (const format of ["yaml", "yaml-1.1"] as const) {
    const dir = createTempDir();
    const filePath = join(dir, "config.yaml");
    writeFileSync(filePath, source);
    const calls = [
      () => readConfig(filePath, format),
      () =>
        writeConfig(
          filePath,
          { mcp_servers: { neon: { url: "https://mcp.neon.tech/mcp" } } },
          format,
          "mcp_servers",
        ),
      () => removeServerFromConfig(filePath, format, "mcp_servers", "neon"),
    ];
    for (const call of calls) {
      assert.throws(call, (err: Error) => {
        assert.strictEqual(
          err.message,
          `Invalid YAML in ${filePath}${expected}`,
        );
        return true;
      });
    }
    assert.strictEqual(readFileSync(filePath, "utf-8"), source);
  }
}

test("YAML: a duplicate key error names the position, not the lines", () => {
  assertYamlErrorHidesSecret(
    `model:\n  api_key: ${SECRET}-1\n  api_key: ${SECRET}-2\nmcp_servers: {}\n`,
    " at line 3, column 3 (DUPLICATE_KEY).",
  );
});

test("YAML: a syntax error names the position, not the lines", () => {
  assertYamlErrorHidesSecret(
    `api_key: ${SECRET}\nbroken: [\n`,
    " at line 3, column 1 (BAD_INDENT).",
  );
});

test("YAML: an error whose message quotes a token names only its code", () => {
  assertYamlErrorHidesSecret(
    `api_key: |${SECRET}\nmcp_servers: {}\n`,
    " at line 1, column 11 (UNEXPECTED_TOKEN).",
  );
});

test("YAML: an unresolved alias does not name the alias", () => {
  assertYamlErrorHidesSecret(
    `mcp_servers:\n  neon:\n    url: *${SECRET}\n`,
    ": an alias could not be resolved.",
  );
});

for (const [name, value] of [
  ["an unresolved tag", `model:\n  api_key: !unknown ${SECRET}\n`],
  ["a collection key", `? [${SECRET}]\n: value\n`],
]) {
  test(`YAML: ${name} does not print the line`, () => {
    const dir = createTempDir();
    const filePath = join(dir, "config.yaml");
    writeFileSync(filePath, `${value}mcp_servers: {}\n`);
    const formats = join(
      dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "formats",
      "index.ts",
    );
    const script = `
      import { readConfig, writeConfig } from ${JSON.stringify(formats)};
      const path = ${JSON.stringify(filePath)};
      readConfig(path, "yaml");
      writeConfig(path, { mcp_servers: { neon: { url: "https://mcp.neon.tech/mcp" } } }, "yaml", "mcp_servers");
    `;
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { encoding: "utf-8" },
    );
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(!result.stderr.includes(SECRET), result.stderr);
    assert.ok(readFileSync(filePath, "utf-8").includes("neon:"));
  });
}

// ── cleanup ──────────────────────────────────────────────────────────────

cleanup();

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
