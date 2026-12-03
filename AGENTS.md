# add-mcp

A CLI to install MCP servers for different coding agents (Claude Code, Cursor, VS Code, OpenCode, Codex, Grok Build) with a single command.

## Dev environment

- Use bun as package manager and to run package.json scripts
- [Fallow](https://github.com/fallow-rs/fallow) is a local dev dependency (`bun run fallow`). It reports unused code, duplication, and complexity across the repo; fix what matters locally and ignore noise when appropriate. It does not run in GitHub Actions.

## Changelog

`CHANGELOG.md` is for **user-facing** changes only: new features and bug fixes that affect people using the CLI. Skip internal-only work (tooling, CI, dev dependencies, refactors with no behavior change). When you ship something that belongs in the changelog, add an entry in the same tone as existing ones and bump `package.json` per semver—often one entry + bump per release batch.

## Dev and PR workflow

1. **Branch from up-to-date `main`** — `git checkout main && git pull`.
2. **Implement the change** — keep the diff focused; match existing style and patterns.
3. **Tests** — add or extend tests so behavior and edge cases are covered by the spec. Prefer **unit tests without mocks** and **e2e tests without mocks** (this repo’s style). Test files are listed one by one in the `test`, `test:unit`, and `test:e2e` scripts; add a new one as `tsx --import ./tests/home-sandbox.mjs tests/<name>.test.ts`. The preload points HOME and every agent home variable at a temp directory, so global installs in tests never touch your own agent configs, and fails the run when an `fs` write call (`writeFile`, `mkdir`, `rm`, `rename`, `copyFile`, and their sync and promise forms) targets the real home outside the repo. The oracle (`tests/config-preservation.oracle.test.ts`, run with `bun run test:oracles` or the gap check `bun run gaps:oracles`) loads the same preload through `vitest.config.ts`, so mutants that turn project installs into global ones never reach real configs.
4. **Typecheck** — `bun run typecheck`; fix all reported issues.
5. **Tests** — `bun run test`; fix failures.
6. **Quality pass** — run `bun run fmt`, then `bun run build`, `bun run typecheck`, and `bun run test` again so formatting, build, types, and tests are all green.
7. **Fallow** — `bun run fallow` (or `bun run fallow -- --summary`). Address findings that are clearly worth it; not every Fallow warning needs a code change.
8. **Release notes** — if the change is user-facing (feature or bug fix), add a short `CHANGELOG.md` entry and bump `package.json` per semver; otherwise skip the changelog.
9. **README** — update only if end users need to know about a new or changed feature.
10. **PR** — push your branch and open a pull request against `main`.

CI runs registry verification, typecheck, a subset of unit/e2e tests, and build. Keep local runs of the full `test` script green before you rely on CI.

## Registry data

`registry.json` is generated: never hand-edit it. `bun run registry:sync` rebuilds it from integrations.sh and merges `registry.overlay.json` last; hand-curated entries go in the overlay. `bun run registry:verify` fails when an overlay entry is missing or changed in `registry.json`, or when another entry shares its install target. Put `bun run registry:diff` output in the PR description of every registry change.

## Releasing

`add-mcp` ships through a locked-down GitHub Actions pipeline using npm Trusted Publishing (OIDC), provenance attestation, and `npm stage publish` with WebAuthn-gated maintainer approval. **There is no supported `npm publish` from a laptop.** See [docs/RELEASING.md](docs/RELEASING.md) for the one-time setup checklist, per-release runbook, and break-glass procedure.

<!-- BEGIN @tanstack/oracles (template 4) -->

## Oracle tests

This repository tests its design with `@tanstack/oracles`. An oracle
captures the code's design as laws and enforces them against an independent
model. Work oracle first, production second.

**Who owns what.** The laws belong to the people who maintain this
repository: what the code promises, the authority for each promise, and its
limits. Propose a law, but do not adopt or change one without their
approval. The production code that the oracles own is yours. Whenever you
change it, do a good job, not a minimal or lazy one: the fast, small,
elegant version, as an optimizing compiler for the oracle would write it.
Anything that keeps every oracle passing is allowed, so a big refactor is
fine when it makes the code better; the oracle is the review. Keep it in
proportion to the task: improve the code the work touches, and when you see
a larger win elsewhere, offer it instead of turning the task into a long
optimization project.

**How the work goes.**

- **Probe first.** Before you propose anything, call the real code with
  small scripts and show what they print. Every law and every finding comes
  with a probe that can be rerun.
- **Propose the laws, then build only the approved ones.** Each law is a
  "For every …" sentence with where its promise is written: the docs, a
  test, or a maintainer's decision. A question nobody has decided is fine:
  state it as a limit.
- **Red first, like TDD, but the oracle goes red.** A bug becomes a law and
  a history that fail on the unchanged code. Then fix production at once,
  and show the run going green.
- **Never weaken or quarantine an oracle:** no skip, no `test.fails`, no
  loosened expectation, no switch that turns a check off.
- **Build the strongest model the laws need.** Compare every observable
  result they speak about. The model states the rule a user relies on,
  never the code's algorithm, even when the docs describe that algorithm.
  Give each law a calibration: a wrong answer the check must reject.
- **Run the oracles only through the gap check, never Vitest alone.** It
  prints each test file's result first, then each gap as it is judged, and
  ends with one `oracle-gaps: done` line. A run
  can take minutes: start it in the background with output to a log at a
  path of its own (never a fixed path under `/tmp`), and read the new lines
  every few seconds, acting on a failure first. Stop a
  run only by the process ID you recorded, never by name.
- **Green is not done.** A gap is a change to the owned code that no law
  notices. There are no equivalent mutants: never call one equivalent.
  Widen the histories or the check until the oracle sees it, and keep going
  until a bug or a design question turns up.
- **Report classes of bugs:** the rule broken, and the measured share of
  generated inputs that break it. Never call one minor.

**Skills.**

- To explore an area of the code (or the whole repository), find where an
  oracle would help, or propose a new one, read
  `node_modules/@tanstack/oracles/skills/oracles-explore/SKILL.md` in full
  and follow it.
- Before you create or change an oracle, or change production code that an
  oracle owns, read `node_modules/@tanstack/oracles/skills/oracles-design/SKILL.md`
  in full and follow it.
- Before you review oracle work, read
  `node_modules/@tanstack/oracles/skills/oracles-review/SKILL.md` in full.
- Before you act on review findings, read
  `node_modules/@tanstack/oracles/skills/oracles-evaluate-review/SKILL.md` in
  full.
- Lint each oracle file and each changed production file after you edit it
  (`bun run lint:oracles`). Fix every report. Do not disable a rule.
- Typecheck each oracle file after you edit it (`bun run typecheck`; Vitest
  strips types without checking them).
- Oracle files: `tests/**/*oracle*.test.ts`. Gap check: `bun run gaps:oracles`.

<!-- END @tanstack/oracles -->
