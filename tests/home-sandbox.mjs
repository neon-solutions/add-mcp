// Loaded before every test file (`tsx --import ./tests/home-sandbox.mjs`) and,
// through NODE_OPTIONS, before every process a test spawns. src/agents.ts and
// src/installer.ts resolve global config paths from HOME and the agents' own
// *_HOME variables when they load, so a test that installs globally writes
// wherever those point. Here they point at a fresh temp directory, and any
// write under the developer's real home outside this repository is refused
// and fails the run.
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const realHome = resolve(userInfo().homedir);
const repoRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const tempRoot = resolve(tmpdir());
// GitHub Actions keeps RUNNER_TEMP, and the step summary file Vitest's
// reporter writes, under the runner's home.
const writableRoots = [repoRoot, tempRoot, process.env.RUNNER_TEMP]
  .filter(Boolean)
  .map((dir) => resolve(dir));
const inside = (path, dir) => path === dir || path.startsWith(dir + sep);
for (const dir of writableRoots) {
  if (inside(realHome, dir)) {
    throw new Error(
      `home-sandbox: ${dir} contains the real home ${realHome}, so writes into it cannot be told apart from test writes`,
    );
  }
}

// A spawned process inherits the parent's sandbox, and keeps a HOME a test set
// for it explicitly.
if (!process.env.ADD_MCP_TEST_HOME) {
  const home = fs.mkdtempSync(join(tmpdir(), "add-mcp-test-home-"));
  Object.assign(process.env, {
    ADD_MCP_TEST_HOME: home,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    CLINE_DIR: join(home, ".cline"),
    CODEX_HOME: join(home, ".codex"),
    COPILOT_HOME: join(home, ".copilot"),
    GROK_HOME: join(home, ".grok"),
    HERMES_HOME: join(home, ".hermes"),
    JUNIE_HOME: join(home, ".junie"),
    KIMI_CODE_HOME: join(home, ".kimi-code"),
    OPENCLAW_HOME: home,
    PI_CODING_AGENT_DIR: join(home, ".pi", "agent"),
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${import.meta.url}`]
      .filter(Boolean)
      .join(" "),
  });
  // Each of these points OpenClaw away from $OPENCLAW_HOME/.openclaw/openclaw.json.
  for (const name of [
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_PROFILE",
  ]) {
    delete process.env[name];
  }
  process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
}

if (resolve(homedir()) === realHome) {
  throw new Error(
    `home-sandbox: homedir() is the real home ${realHome}; refusing to run tests against it`,
  );
}

const toPath = (target) => {
  if (typeof target === "string") return resolve(target);
  if (target instanceof URL) return fileURLToPath(target);
  if (Buffer.isBuffer(target)) return resolve(target.toString());
  return undefined;
};
const fenced = (target) => {
  const path = toPath(target);
  return (
    path !== undefined &&
    inside(path, realHome) &&
    !writableRoots.some((dir) => inside(path, dir))
  );
};

// tests/home-sandbox.test.ts reads this list to take back its one deliberate
// refusal.
const refused = [];
globalThis[Symbol.for("add-mcp.home-sandbox.refused")] = refused;
process.on("exit", () => {
  if (refused.length === 0) return;
  console.error(
    `home-sandbox: refused ${refused.length} write(s) into the real home directory:\n  ${refused.join("\n  ")}`,
  );
  process.exitCode = 1;
});

// Each entry: the function name and how many leading arguments are paths.
const writers = [
  ["writeFile", 1],
  ["appendFile", 1],
  ["mkdir", 1],
  ["rm", 1],
  ["rmdir", 1],
  ["unlink", 1],
  ["chmod", 1],
  ["rename", 2],
  ["copyFile", 2],
  ["cp", 2],
  ["symlink", 2],
];
const fence = (target, name, paths) => {
  const original = target[name];
  if (typeof original !== "function") return;
  target[name] = function (...args) {
    const path = args.slice(0, paths).find(fenced);
    if (path !== undefined) {
      refused.push(`${name} ${toPath(path)}`);
      throw new Error(
        `home-sandbox: refused ${name} on ${toPath(path)}, which is in the real home directory`,
      );
    }
    return original.apply(this, args);
  };
};
for (const [name, paths] of writers) {
  fence(fs, `${name}Sync`, paths);
  fence(fs, name, paths);
  fence(fsp, name, paths);
}
syncBuiltinESMExports();
