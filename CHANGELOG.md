# Changelog

## [Unreleased]

- fix option and command target parsing. Each `-a` and `--approve-tool` takes one value, so `add-mcp remove -a cursor neon -y` removes `neon` from Cursor instead of failing with `Invalid agents: neon`, and `add-mcp find -a cursor neon` keeps its keyword; repeat the flag for more values. `-a constructor` and other built-in object property names exit with `Invalid agents: constructor` instead of a `TypeError`. In command targets, a quote at the start of an argument groups it (`--label 'a b'` writes `"a b"`), quotes inside a word stay literal, and an unclosed quote such as `--name 'O Brien` fails before writing. Path targets split off trailing flags and quoted arguments: `"/usr/local/bin/my-server --flag"` writes `command: "/usr/local/bin/my-server"` and `args: ["--flag"]`, and `'/usr/local/bin/my-server "hello world"'` writes `args: ["hello world"]`, while spaces and dashes inside a path such as `/Applications/My App -Beta/bin/server` stay in the path.
- fix OpenCode and GitHub Copilot CLI configs that start with a UTF-8 byte order mark, which Windows editors often save. Installs, `list`, and `remove` failed with `Invalid JSON`; they now read the file. A Copilot CLI file is written back without the byte order mark, since Copilot CLI parses it as strict JSON.
- `list` and `remove` report a JSON config with a syntax error or a top level that is not an object, with the file name. A syntax error also names the line and column, except in GitHub Copilot CLI and OpenCode configs, which report `Invalid JSON in <file>`. `list` printed whatever part of the file parsed, without an error: the servers before a syntax error, or no servers for a top-level array, where `remove` then reported no matching server. A Copilot CLI `.mcp.json` holding only `}` and a config holding an unclosed block comment such as `/* unclosed` are now refused instead of read as empty.
- `remove` deletes every copy of a server name that a JSON config repeats. Only the first copy was removed, and agents read the last, so the server stayed installed. Comments inside that server map are not kept.
- OpenCode `remove` no longer deletes a setting under `mcp.servers` that is not a server (for example `"note": "hello"`). `list` never showed it, and `remove` reported it as removed.
- fix `upsertServer`, `installServer`, and `add-mcp sync` writing remote servers into Claude Desktop's `claude_desktop_config.json`, which only takes stdio servers. Installs to an agent that doesn't support the server's transport now fail without touching the file, and `sync` lists those targets as skipped.
- `add-mcp <url> -y` skips agents that don't support the server's transport when it picks the agents itself, as `--all` does, instead of exiting 1. `-a claude-desktop` with a URL still fails.
- fix Hermes installs that wrote a header, env, or argument value of `=` or `<<`, or one holding a tab, unquoted, so Hermes could not load `$HERMES_HOME/config.yaml`; timestamp-like values such as `2026-10-23T10:00:00.` are now quoted too. Values and header or env names holding U+2028, U+2029, U+0085, U+FFFE, U+FFFF, DEL, or a C1 control character are now written as `\u` escapes, in Goose configs as well; written raw, Hermes refused the file or read a line break. A Goose install with a header or env name of `<<` no longer fails with `Invalid YAML`.

## [2.8.0] - 2026-12-11

- fix the server name `find` picks for registry entries without a title. Only a leading `com.` is now removed, so `com.intercom/mcp` installs as `intercom` instead of `inter`, and `io.github.commerce/tool` as `io-github-commerce-tool` instead of `io-github-merce-tool`. A server installed under the old name stays in your config; reinstalling adds a second entry under the new name, so remove the old one with `add-mcp remove`.
- `find` no longer fills remote URL placeholders such as `{constructor}` or `{toString}` with JavaScript built-ins (`function Object() { [native code] }`); they stay as placeholders like any other unset variable.
- `find` exits with an error that names the server when a registry package argument has type `named` but no `name` (or a blank one). It used to crash with `TypeError: Cannot read properties of undefined (reading 'trim')`, or, for a blank name, write a bare `--` flag. Interactive installs fail before asking for any value.
- fix global `list`, `remove`, and `sync` for Claude Code when only `~/.claude.json` exists. A global install writes `~/.claude.json` without creating `~/.claude/`, and Claude Code was detected only by `~/.claude/`, so the server just installed did not show up.
- Goose's own `builtin`, `platform`, and `frontend` extensions (such as `developer` and `memory`) no longer show up in `list` and `sync`, and `remove` leaves them in place. Installing a server under one of their names now fails with an error instead of replacing the extension.
- `--auto-approve` for Claude Code refuses a `.claude/settings.local.json` or `~/.claude/settings.json` that is not a JSON object, has a syntax error, or has a `permissions` value that is not an object or a `permissions.allow` value that is not an array. add-mcp used to replace a non-object file with new settings, and on a syntax error it had already written the server to `.mcp.json` or `~/.claude.json`. Now the install fails with the file name and neither file changes.
- Values entered for `${VAR}` placeholders in `--header`, `--env`, `--args`, and registry package arguments are now written exactly as typed. A value containing `$$`, `$&`, `` $` ``, or `$'` was rewritten before it reached the config (for example `abc$$def` became `abc$def`), and a value containing another placeholder such as `${B}` had that placeholder filled in with the next answer. A placeholder repeated within one value, or across the values of one `--header`, `--env`, or `--args` list, is now asked for once and reused.
- fix `add-mcp sync` reporting `env differs` or `headers differ` for servers that are identical in both agents. Zed, Goose, OpenCode, and Kilo Code write an empty `env`, `envs`, `environment`, or `headers` object where Cursor, Claude Code, Claude Desktop, and VS Code leave the field out, so a second `add-mcp sync -y` skipped the servers the first run had just synced. An empty object and a missing field now count as the same.
- fix `sync` replacing or deleting servers that share a name with a different server. A rename or addition onto a name that held a different server overwrote it, and a server added under a renamed server's old name was deleted by the rename (on every agent except OpenCode); `sync` exited 0 in both cases. Such renames and additions are now listed under "Skipped (name collisions)" and not written, the rest of the plan still runs, and `sync` exits 1. A server added under a renamed server's old name is kept.
- add the `openclaw` agent. It installs globally into `mcp.servers` in `openclaw.json`, found the way OpenClaw finds it (`OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE`, `OPENCLAW_HOME`, default `~/.openclaw/openclaw.json`); `--timeout` is written as `requestTimeoutMs`.
- add the `devin` agent for Devin CLI and Devin Local in Devin Desktop. Project installs write `.devin/mcp_config.json` and global installs write `$XDG_CONFIG_HOME/devin/mcp_config.json` (default `~/.config/devin`, `%APPDATA%\devin` on Windows); `--scopes` is written as `oauthScopes`.
- add the `amp` agent (alias `ampcode`). It writes the `amp.mcpServers` key in `.amp/settings.json` for project installs and `$XDG_CONFIG_HOME/amp/settings.json` (default `~/.config/amp/settings.json`) for global installs, keeping the file's other settings and comments.
- refresh the server registry from integrations.sh and filter broken servers and misconfigured headers during registry sync.

## [2.7.0] - 2026-12-02

- JSON configs with a syntax error or a top level that is not an object are now left untouched, and the install or remove fails with the file name and, for a syntax error, the line and column. add-mcp used to edit a broken file in place and report success, and replaced a file whose top level was an array with fresh JSON. Removing the only server from a map with a trailing comma no longer leaves `{ , }` behind.
- fix Codex and Grok Build installs and removes for TOML configs that add-mcp misread or damaged. A string holding the same control character twice (for example an ANSI escape in a status line) was written back with a raw control character, so the file stopped parsing for add-mcp and for Codex. Tables or keys named `constructor`, `toString`, and the like made reads fail, and valid TOML 1.0 such as local times or mixed-type arrays was refused. add-mcp now reads and writes TOML with `smol-toml`. Rewritten files keep the same layout with three visible differences: sub-tables are no longer indented, integers are written without `_` separators, and multi-line strings (`"""..."""`) are written as single-line strings with `\n` escapes. The values are unchanged.
- refuse server names that are built-in JavaScript object properties (`__proto__`, `constructor`, `toString`, `hasOwnProperty`, and the other `Object.prototype` names). Installing under one of them reported success but wrote the server's fields into the server map as if they were servers (`__proto__`), or wrote a TOML file add-mcp could not read back, so `list`, `remove`, and later installs for Codex and Grok Build failed. `add-mcp` now exits with an error that names the server, and `upsertServer` returns `success: false`; nothing is written. Removing an existing entry under such a name still works.
- JSON and JSONC configs (Cursor, VS Code, Claude Code, and the other JSON agents) keep the comments inside their server map when a server is added or replaced. add-mcp rewrote the whole `mcpServers` object, so comments above or inside other servers' entries were dropped; it now writes only the entry it installs.
- fix installs into JSON configs whose top-level settings all look like MCP servers (each an object with a string `type`, `url`, or `command`, such as `{"theme": {"type": "dark"}}`). add-mcp moved those settings into `mcpServers`, so Cursor and other JSON agents treated them as servers, and VS Code got them in an `mcpServers` key it does not read. Only the files GitHub Copilot CLI reads (`$COPILOT_HOME/mcp-config.json`, default `~/.copilot/mcp-config.json`, and a project `.mcp.json` or `.github/mcp.json`) still lift a bare root server map into `mcpServers`.

## [2.6.2] - 2026-12-02

- fix command targets with repeated spaces or tabs, such as `"npx  -y mcp-server-github"`. add-mcp wrote an empty-string argument for each extra space, treated a tab-separated command as a package name, and could infer the wrong server name. Any run of whitespace now separates arguments.

## [2.6.1] - 2026-10-31

- YAML config errors (Goose, Hermes Agent) name the file, line, column, and YAML error code, and no longer quote the file's contents. YAML warnings are no longer printed. Error excerpts, error messages, and warnings could copy values such as API keys in `~/.hermes/config.yaml` into the terminal.

## [2.6.0] - 2026-10-23

- add `factory-droid` (aliases `droid`, `factory`) support for Factory Droid, with project installs to `.factory/mcp.json` and global installs to `~/.factory/mcp.json`. `--timeout` maps to Droid's `timeout` in milliseconds.
- add `hermes` (alias `hermes-agent`) support for Hermes Agent, a global install to `mcp_servers` in `$HERMES_HOME/config.yaml` (default `~/.hermes/config.yaml`, or the profile selected with `hermes profile use`). `--timeout` maps to Hermes's `timeout` in seconds.
- YAML configs (Goose, Hermes Agent) keep their comments and formatting when a server is added or removed.
- add `junie` (JetBrains) support for Junie CLI and the Junie JetBrains IDE plugin, with project installs to `.junie/mcp/mcp.json` and global installs to `$JUNIE_HOME/mcp/mcp.json` (default `~/.junie/mcp/mcp.json`). `--timeout`, `--scopes`, and `--auto-approve` are dropped for Junie with a warning.

## [2.4.1] - 2026-09-29

- fix GitHub Copilot CLI global installs and detection to use `$COPILOT_HOME` (default `~/.copilot`), the directory Copilot CLI reads. With `XDG_CONFIG_HOME` set, add-mcp wrote `$XDG_CONFIG_HOME/mcp-config.json`, which Copilot CLI never loads, and detected Copilot CLI whenever that directory existed. An existing `$XDG_CONFIG_HOME/mcp-config.json` is left untouched; rerun the install to write the Copilot CLI path. Global `list` and `remove` now read the corrected path, so entries that exist only in the old file no longer show up there.

## [2.4.0] - 2026-09-07

- read and write OpenCode V2 `mcp.servers` configs, including mixed V1/V2 files. Existing V1 `mcp.<name>` entries stay in that shape; a native entry wins when the same name exists in both maps. New files still use the V1 shape. A rename keeps the server in its existing map; if the destination name already exists for the same server, the alias is removed. If that name is a different server, the rename fails and both entries stay. Sync will not add an OpenCode server under a name that already holds a different server, and does not delete an OpenCode alias a second time after the rename. A rename onto `mcp.timeout` / `mcp.servers` settings translates `enabled`/`disabled`, V1 millisecond `timeout` to native `timeout.request`, and OAuth `clientId`/`client_id` field names. Kilo Code is unchanged.
- write GitHub Copilot CLI project installs to `.mcp.json` (or an existing `.github/mcp.json` when `.mcp.json` is absent) with `mcpServers`, matching Copilot CLI 1.0.22+. `.vscode/mcp.json` stays the VS Code agent path. A project `.mcp.json` is shared with Claude Code; removing a server from either agent removes it for both.
- write Copilot CLI project files as strict JSON. Copilot CLI rejects comments and would otherwise skip the file after a successful install.
- refuse local Claude Code and Copilot CLI writes that would create `.mcp.json` beside an existing `.github/mcp.json`.
- keep `list` going when one agent's config is unreadable, print that agent's error, and exit nonzero. `remove` and `sync` report the same read errors, skip that file for every agent that uses it, and exit nonzero instead of treating it as empty.
- exit nonzero when any selected agent fails to install, and print `Failed` or `Installed with errors` instead of `Done!`.
- skip confirming a `sync` plan that cannot run, and exit nonzero when Copilot/Claude writes are blocked.
- add `pi` support through the [`pi-mcp-adapter`](https://github.com/nicobailon/pi-mcp-adapter) extension, with project installs to `.pi/mcp.json` and global installs to `$PI_CODING_AGENT_DIR/mcp.json` (default `~/.pi/agent/mcp.json`), including native `requestTimeoutMs` mapping; alias: `pi-agent`. Pi itself has no built-in MCP.
- add `mastracode` support with project installs to `.mastracode/mcp.json` and global installs to `~/.mastracode/mcp.json`, mapping `--scopes` to `oauth.scopes`; alias: `mastra`. Native files are used so installs do not share Claude Code's `.mcp.json`.
- refresh the registry from integrations.sh, preserve Algolia, MDN, Cosmic, SigNoz, and Zillow through the overlay, and remove unnecessary Authorization headers for Cosmic, SigNoz, and Zillow.

## [2.3.0] - 2026-08-23

- add `--bearer-token-env <name>` for remote servers. fx writes it as `bearer_token_env`. Other agents drop it with a warning. When the same run also passes `--header Authorization`, fx omits that header, warns, and keeps `bearer_token_env`; other agents keep the header. Authorization without `--bearer-token-env` still fails on fx. Empty, whitespace, and non-identifier names fail in the CLI and the SDK.

## [2.2.0] - 2026-08-23

- add `fx` support with global installs to `~/.fx/mcp.json`, using fx's `mcp` config key, `local`/`http`/`sse` server types, a command array for stdio, and `environment`. fx does not load repository-local MCP files, so there is no project install path. A literal `Authorization` header is rejected rather than written, because fx refuses that header at runtime.
- fix `sync` comparing command-array agents against `args` as stored, so a Cursor `command`/`args` pair and an fx command array for the same package no longer look like a conflict.

## [2.1.0] - 2026-08-12

- add `kilo-code` support with project installs to `kilo.json` and global installs to `~/.config/kilo/kilo.json`, using Kilo Code's `mcp` config key, `local`/`remote` server types, and per-server `timeout`. Existing `.kilo/`, `.kilocode/`, and root `kilo.jsonc` configs are reused instead of creating a second config; aliases: `kilo`, `kilocode`.
- add `kiro-cli` support with project installs to `.kiro/settings/mcp.json` and global installs to `~/.kiro/settings/mcp.json` (the same files the Kiro IDE reads), covering stdio and remote servers plus a native millisecond `timeout`; alias: `kiro`. Co-authored with @donatoaz ([#36](https://github.com/neon-solutions/add-mcp/pull/36))
- add `kimi-code` support with project installs to `.kimi-code/mcp.json` and global installs to `$KIMI_CODE_HOME/mcp.json` (default `~/.kimi-code/mcp.json`), using Kimi Code's `mcpServers` key, explicit `transport` field, and `toolTimeoutMs`; alias: `kimi`.
- fix `list`, `find`, `remove`, and `sync` for OpenCode-style servers that store the command and its arguments as a single array, which previously read as an empty entry and could not be matched or synced to other agents.
- prefer OpenCode's `opencode.jsonc` over `opencode.json` when both exist, write jsonc when neither does, and reuse an existing `.opencode/` config instead of creating a second file at the project root ([#96](https://github.com/neon-solutions/add-mcp/pull/96))

## [2.0.0] - 2026-07-22

- **BREAKING:** re-installing a server under an existing name now replaces that server's entire entry instead of deep-merging the new fields into the old entry. Callers that relied on omitted fields surviving a re-install must now pass the complete desired server configuration. This prevents stale fields from producing invalid hybrid configs — most damaging when an old stdio entry (`command`/`args`/`env`) was combined with a new remote install (`type`/`url`). Applies to the TOML, JSON, and YAML writers; unrelated servers and all other config sections are still preserved ([#83](https://github.com/neon-solutions/add-mcp/pull/83))
- add `grok-build` support with project installs to `.grok/config.toml` and global installs to `$GROK_HOME/config.toml` (default `~/.grok/config.toml`), using native `mcp_servers` TOML tables and `tool_timeout_sec`; alias: `grok`. Co-authored with @franjorub

## [1.14.1] - 2026-07-22

- recognize Gemini CLI's legacy `httpUrl` field across `list`, `remove`, and `sync`, preserving the endpoint and headers when syncing the server to other agents. Co-authored with @preciousimo ([#33](https://github.com/neon-solutions/add-mcp/issues/33), [#79](https://github.com/neon-solutions/add-mcp/pull/79))

## [1.14.0] - 2026-07-06

- move the default `find` / `search` registry to its new home at `https://add-mcp.com/registry/api/v1/servers` (label: "add-mcp registry"). The previous `mcp.agent-tooling.dev` URL keeps working; saved configs referencing it are migrated automatically on the next `find` / `search` run (custom labels are preserved, duplicates are deduped).

## [1.13.3] - 2026-07-06

- show registry result install targets, such as remote MCP URLs or package names, instead of reverse-domain registry IDs in `find` / `search` selection rows.

## [1.13.2] - 2026-07-06

- make `find` / `search` default to the integrations.sh registry on first run instead of prompting for an initial registry selection.

## [1.13.1] - 2026-07-05

- expand the `find` / `search` registry from integrations.sh data and update registry messaging to point maintainers to integrations.sh.

## [1.13.0] - 2026-06-29

- add interactive project/global scope selection after agent selection when every selected agent supports both scopes; `-g` still forces global and `-y` stays deterministic.
- use one shared install scope per run: selections that include any global-only agent now install globally for all selected agents instead of mixing project and global configs.

## [1.12.0] - 2026-06-21

- add `--auto-approve` and repeatable `--approve-tool <tool>` to preconfigure agent-level MCP tool approval. Capability-gated per client and mapped to each client's native mechanism: Codex writes approval modes to `config.toml` (`tools.<name>.approval_mode = "approve"`, or `default_tools_approval_mode` for all tools); Claude Code writes permission allow rules (`mcp__<server>__<tool>`, or `mcp__<server>` for all tools) to a separate settings file (`.claude/settings.local.json` for project installs, `~/.claude/settings.json` for global) while keeping the MCP server entry clean. Agents that don't support auto-approval have it dropped with a warning. Co-authored with @RhysSullivan ([#32](https://github.com/neon-solutions/add-mcp/pull/32))
- update Antigravity configuration to the latest shared MCP config path at `~/.gemini/config/mcp_config.json`, used by Antigravity, Antigravity IDE, and Antigravity CLI.

## [1.11.0] - 2026-06-20

- add `--timeout <ms>` and `--scopes <scopes>` (alias `--oauth-scopes`) flags for remote servers. Fields are capability-gated per client and mapped to each client's native shape: `--timeout` → Claude Code / Gemini CLI `timeout`; `--scopes` → Cursor `auth.scopes` and Gemini CLI `oauth.scopes`. Agents that don't support a field have it dropped with a warning, so other agents still receive it ([#51](https://github.com/neon-solutions/add-mcp/issues/51))
- make `transformConfig` required for every agent and gate writes through a single canonical schema, so only known fields are ever written to a client config (previously Claude Code, Claude Desktop, Gemini CLI, VS Code, and mcporter wrote the raw config and could leak unknown fields)

## [1.10.4] - 2026-05-23

- add `-h` shorthand for `--header` (use `--help` for help)

## [1.10.3] - 2026-05-23

- add `windsurf` support with global installs written to `~/.codeium/windsurf/mcp_config.json` (`mcpServers`); aliases: `codeium`, `cascade` ([#31](https://github.com/neon-solutions/add-mcp/pull/31))

## [1.10.2] - 2026-05-23

- fix command targets containing absolute, home-relative, dot-relative, or Windows drive paths to stay intact as the single executable command — previously `add-mcp "/Applications/My App/bin/server"` was naively split on spaces, producing `command: "/Applications/My"` with the rest treated as args (regression for paths with spaces, e.g. macOS `.app` bundles); use `--args` to pass arguments alongside a path target ([#29](https://github.com/neon-solutions/add-mcp/issues/29))

## [1.10.1] - 2026-05-22

- use single quotes in `--header` / `--env` "Use 'Key: Value' format." error messages so the example matches the recommended shell-quoting style (was double quotes, which contradicted the shell-expansion hint that recommends single quotes)

## [1.10.0] - 2026-05-21

- expose programmatic API

## [1.9.1] - 2026-05-21

- reject `--env "KEY="` with empty value (previously silently written to agent config, breaking the MCP server at runtime); error message now hints at shell expansion when a `${VAR}` was likely eaten
- hint at shell expansion in the `--header` error message when a value is empty (`--header "Key: ${UNSET}"` after the shell ate the placeholder) — suggests using single quotes to pass the `${VAR}` template literally
- option help text for `--header`, `--env`, and `--args` now mentions the single-quote requirement so the shell does not expand `${VAR}` placeholders

## [1.9.0] - 2026-05-21

- prompt for `${VAR}` template values in `--env`, `--header`, and `--args` flags during interactive mode (skipped optional keys are omitted from written config)
- prompt for package environment variables, headers, and registry `packageArguments` during `find` search installs (named flags preserved as `flag` + `value` argv pairs; positional order preserved; `-y` substitutes `${VAR}` with placeholders)
- fix `find` package installs to align argv ordering with registry `packageArguments`
- allow `pypi` `registryType` in registry entries used by `find`/`search`

## [1.8.1] - 2026-04-07

- fix `find` / `search` package installs to stop pinning npm versions and resolve latest implicitly

## [1.8.0] - 2026-04-05

- add `list` command to display installed MCP servers across detected agents
- add `sync` / `unify` command to synchronize server configurations across agents
- add `remove` command to remove MCP servers from agent configurations

## [1.7.0] - 2026-03-29

- add `find` / `search` command to search MCP registries and install servers
- deprecated `~/.agents/.mcp-lock.json` in favor of `~/.config/add-mcp/config.json`

## [1.6.0] - 2026-03-29

- add repeatable `--env KEY=VALUE` support for local stdio installs (package and command sources)

## [1.5.1] - 2026-03-01

- update Antigravity to support remote MCP servers via `serverUrl` config

## [1.5.0] - 2026-02-28

- Add support for Antigravity

## [1.4.0] - 2026-02-28

- Add support for MCPorter

## [1.3.0] - 2026-02-26

- Add support for Cline VSCode Extension and Cline CLI

## [1.2.2] - 2026-02-21

- fix Goose remote HTTP/SSE header support and simplify header capability handling
- fix Claude Desktop config to only support stdio (remote servers must be added through the Claude Desktop UI)

## [1.2.1] - 2026-02-17

fix Codex remote HTTP header key mapping

## [1.2.0] - 2026-02-16

add `--gitignore` option to append generated project MCP config paths to `.gitignore`

## [1.1.0] - 2026-02-14

add `github-copilot-cli` (Copilot CLI) support with project installs written to `.vscode/mcp.json` (same as VS Code) and global installs written to `~/.copilot/mcp-config.json` (`mcpServers`)

## [1.0.1] - 2026-02-14

fix OpenCode config detection and MCP command generation

## [1.0.0] - 2026-02-09

v1 release 🎉
