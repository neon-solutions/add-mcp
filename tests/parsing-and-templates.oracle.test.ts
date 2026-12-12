/*
This oracle owns the pure parsing, templating, registry, schema, and CLI config
modules: `src/source-parser.ts`, `src/template.ts`, `src/package-arguments.ts`,
`src/find.ts`, `src/schema.ts`, and `src/config.ts`.

Laws:
- P1, `parseSource` classifies remote URLs, packages, and commands with an
  exhaustive, mutually-exclusive remote/local partition and non-empty inferredName.
- P2, `findTemplateVars`, `hasTemplateVars`, `resolveTemplates`,
  `resolveRecordTemplates`, `resolveArrayTemplates`, and
  `substituteTemplatePlaceholders` agree on variable presence, return variable
  names in occurrence order, substitute literal values cleanly, and abort
  cleanly with `cancelled: true` on symbol cancel.
- P3, `definitionsFromPackage`, `buildPackageArgumentsArgvNonInteractive`, and
  `buildPackageArgumentsArgvInteractive` emit normalized flags for named args,
  split repeated positionals on commas, expand templates or emit
  `<your-variable-value-here>` for required/positional gaps, omit unset optional
  named args non-interactively, and return `cancelled: true` on symbol cancel.
- P4, `toEntry` keeps a registry entry, with its npm package, exactly when it
  has a remote or an npm package, and returns null for a null item or one
  without a server, name, description, or version; `resolveServerName` names
  it by its lowercased title, or else by its id without a leading `com.` and
  without any `mcp` (`com.intercom/mcp` → `intercom`, `commcp.foo/bar` →
  `com-foo-bar`); `resolveTemplateUrl` fills only non-empty own keys. Checked
  on generated entries and on every entry of the bundled `registry.json`, with
  and without its title.
- P5, `schema.ts` helpers (`isPrototypeMemberName`, `isBearerTokenEnvName`) and
  `config.ts` (`saveSelectedAgents`, `getLastSelectedAgents`,
  `saveFindRegistries`, `getFindRegistries`) round-trip cleanly under an
  isolated `XDG_CONFIG_HOME`, and a legacy registry URL is migrated, keeping a
  custom label, and written back to `config.json`.
- P6, `splitCommand`, `tokenize`, `inferName`, and `buildServerConfig` split
  path executables from trailing flags and quoted arguments while keeping
  spaces and dashes inside paths, group leading single/double-quoted arguments
  with `\"` / `\\` escapes, preserve in-word quotes and unquoted backslashes,
  and fail loudly on unterminated quotes.
*/

import "./home-sandbox.mjs";
import fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  differs,
  oracleProperty,
  pass,
  type ConstructedHistory,
  type Observation,
  type Verdict,
} from "@tanstack/oracles";
import {
  isLocalSource,
  isRemoteSource,
  parseSource,
  splitCommand,
} from "../src/source-parser.js";
import { buildServerConfig } from "../src/installer.js";
import {
  findTemplateVars,
  hasTemplateVars,
  resolveArrayTemplates,
  resolveRecordTemplates,
  resolveTemplates,
  substituteTemplatePlaceholders,
} from "../src/template.js";
import {
  assertNamedArgumentsHaveNames,
  buildPackageArgumentsArgvInteractive,
  buildPackageArgumentsArgvNonInteractive,
  definitionsFromPackage,
  type RegistryPackageArgumentDefinition,
} from "../src/package-arguments.js";
import {
  resolveServerName,
  resolveTemplateUrl,
  toEntry,
  type RegistryPackageDefinition,
  type RegistryRemoteDefinition,
  type RegistryServerListItem,
} from "../src/find.js";
import { isBearerTokenEnvName, isPrototypeMemberName } from "../src/schema.js";
import {
  DEFAULT_FIND_REGISTRY_LABEL,
  DEFAULT_FIND_REGISTRY_URL,
  LEGACY_FIND_REGISTRY_URL,
  getFindRegistries,
  getLastSelectedAgents,
  saveFindRegistries,
  saveSelectedAgents,
} from "../src/config.js";

const TIMEOUT = 20_000;

// ---------------------------------------------------------------------------
// P1: source-parser.ts

interface SourceHistory {
  readonly kind: "remote" | "package" | "command";
  readonly input: string;
}

const P1_STATES = {
  remote: "remote URL source",
  package: "npm package source",
  command: "local command source",
} as const;

const sourceArb: fc.Arbitrary<SourceHistory> = fc.oneof(
  fc.record({
    kind: fc.constant("remote" as const),
    input: fc.constantFrom(
      "https://mcp.neon.tech/mcp",
      "https://api.github.com/sse",
      "http://localhost:3000/v1/mcp?token=1",
      "https://mcp.neon.tech/sse",
    ),
  }),
  fc.record({
    kind: fc.constant("package" as const),
    input: fc.constantFrom(
      "@modelcontextprotocol/server-postgres",
      "@neon/mcp-server",
      "mcp-server-sqlite",
      "my-mcp-pkg",
    ),
  }),
  fc.record({
    kind: fc.constant("command" as const),
    input: fc.constantFrom(
      "npx -y @neon/mcp",
      "uvx mcp-server-sqlite",
      "node server.js",
      "docker run -i mcp/time",
    ),
  }),
);

oracleProperty({
  id: "P1 parseSource classifies sources with exhaustive remote/local partition",
  owns: [
    "src/source-parser.ts#parseSource",
    "src/source-parser.ts#isRemoteSource",
    "src/source-parser.ts#isLocalSource",
  ],
  law: {
    statement:
      "parseSource classifies remote URLs as remote, npm packages as package, and runner invocations as command, always produces a non-empty inferredName, and satisfies isRemoteSource(p) !== isLocalSource(p).",
    authority: "tests/source-parser.test.ts and src/source-parser.ts.",
    limits: "Valid remote URLs, packages, and command strings.",
  },
  histories: {
    arbitrary: sourceArb,
    runs: 25,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P1_STATES),
    measured: [],
    constructed: [
      {
        name: "https remote URL",
        enters: [P1_STATES.remote],
        build: () => ({ kind: "remote", input: "https://mcp.neon.tech/mcp" }),
      },
      {
        name: "scoped npm package",
        enters: [P1_STATES.package],
        build: () => ({
          kind: "package",
          input: "@modelcontextprotocol/server-postgres",
        }),
      },
      {
        name: "npx command",
        enters: [P1_STATES.command],
        build: () => ({ kind: "command", input: "npx -y @neon/mcp" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => ({
    expectedType: h.kind,
    expectedRemote: h.kind === "remote",
    expectedLocal: h.kind !== "remote",
  }),
  reached: (h) => [
    h.kind === "remote"
      ? P1_STATES.remote
      : h.kind === "package"
        ? P1_STATES.package
        : P1_STATES.command,
  ],
  driver: async (plan, observe) => {
    try {
      const parsed = parseSource(plan.input);
      observe("parsed", {
        threw: false,
        type: parsed.type,
        isRemote: isRemoteSource(parsed),
        isLocal: isLocalSource(parsed),
        hasInferredName: parsed.inferredName.trim().length > 0,
      });
    } catch {
      observe("parsed", {
        threw: true,
        type: null,
        isRemote: false,
        isLocal: false,
        hasInferredName: false,
      });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "parsed")?.value;
    return (
      differs(
        "parseSource",
        "P1 parseSource classification",
        actual,
        {
          threw: false,
          type: expected.expectedType,
          isRemote: expected.expectedRemote,
          isLocal: expected.expectedLocal,
          hasInferredName: true,
        },
        "parseSource classification violated partition or inferredName invariant",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "remote URL misclassified as local",
      law: "P1 parseSource classification",
      history: { constructed: "https remote URL" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "parsed"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  isLocal: true,
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P2: template.ts

type TemplateAnswerKind = "plain" | "dollar-patterns" | "placeholder-text";
type TemplateCancelAt = "none" | "first" | "second";

interface TemplateHistory {
  readonly vars: ReadonlyArray<string>;
  readonly secondVars: ReadonlyArray<string>;
  readonly prefix: string;
  readonly suffix: string;
  readonly answerKind: TemplateAnswerKind;
  readonly cancelAt: TemplateCancelAt;
}

const P2_STATES = {
  noVars: "string with no template vars",
  singleVar: "single template var",
  multiVar: "multiple distinct template vars",
  repeatedVar: "repeated template var within one value",
  sharedAcrossEntries: "variable shared across record and array entries",
  dollarAnswer: "answer contains $ replacement patterns",
  placeholderAnswer: "answer contains another ${VAR} placeholder",
  cancelled: "prompt cancelled returns original value",
} as const;

const templateVarArb = fc.constantFrom("API_KEY", "TOKEN", "HOST", "PORT");

const templateArb = fc.record<TemplateHistory>({
  vars: fc.array(templateVarArb, { maxLength: 4 }),
  secondVars: fc.array(templateVarArb, { maxLength: 2 }),
  prefix: fc.constantFrom("Bearer ", "https://", "plain-"),
  suffix: fc.constantFrom("/mcp", ":8080", ""),
  answerKind: fc.constantFrom<TemplateAnswerKind>(
    "plain",
    "dollar-patterns",
    "placeholder-text",
  ),
  cancelAt: fc.constantFrom<TemplateCancelAt>("none", "first", "second"),
});

function formatTemplateString(
  prefix: string,
  vars: ReadonlyArray<string>,
  suffix: string,
): string {
  return vars.length === 0
    ? `${prefix}static${suffix}`
    : `${prefix}${vars.map((v) => `\${${v}}`).join("-")}${suffix}`;
}

function buildTemplateInput(h: TemplateHistory) {
  const input = formatTemplateString(h.prefix, h.vars, h.suffix);
  const secondInput = formatTemplateString("x-", h.secondVars, "");
  const singleUnique = Array.from(new Set(h.vars));
  const batchUnique = Array.from(new Set([...h.vars, ...h.secondVars]));
  const values: Record<string, string> = {};
  for (let i = 0; i < batchUnique.length; i++) {
    const v = batchUnique[i]!;
    if (h.answerKind === "dollar-patterns") {
      values[v] = `val$$${i}$&$'\`${v.toLowerCase()}`;
    } else if (h.answerKind === "placeholder-text") {
      const nextVar = batchUnique[i + 1] ?? batchUnique[0]!;
      values[v] = i === 0 ? `\${${nextVar}}` : `val_${i}_${v.toLowerCase()}`;
    } else {
      values[v] = `val_${i}_${v.toLowerCase()}`;
    }
  }
  const placeholder = h.answerKind === "dollar-patterns" ? "SUB$$$&" : "SUB";
  const cancelIndex =
    h.cancelAt === "first" ? 0 : h.cancelAt === "second" ? 1 : -1;
  const singleCancels = cancelIndex >= 0 && singleUnique.length > cancelIndex;
  const batchCancels = cancelIndex >= 0 && batchUnique.length > cancelIndex;
  const substitutedSingle =
    h.vars.length === 0
      ? input
      : `${h.prefix}${h.vars.map((v) => values[v]!).join("-")}${h.suffix}`;
  const substitutedSecond =
    h.secondVars.length === 0
      ? secondInput
      : `x-${h.secondVars.map((v) => values[v]!).join("-")}`;
  const expectedOutput = singleCancels ? input : substitutedSingle;
  const expectedSubstituted =
    h.vars.length === 0
      ? input
      : `${h.prefix}${h.vars.map(() => placeholder).join("-")}${h.suffix}`;
  const hasRepeatedInSingle = h.vars.length > singleUnique.length;
  const singleSet = new Set(singleUnique);
  const hasSharedAcrossEntries = h.secondVars.some((v) => singleSet.has(v));
  return {
    input,
    secondInput,
    vars: h.vars,
    singleUnique,
    batchUnique,
    values,
    placeholder,
    answerKind: h.answerKind,
    cancelIndex,
    singleCancels,
    batchCancels,
    hasRepeatedInSingle,
    hasSharedAcrossEntries,
    expectedOutput,
    expectedRecordResolved: batchCancels
      ? { first: input, second: secondInput }
      : { first: substitutedSingle, second: substitutedSecond },
    expectedArrayResolved: batchCancels
      ? [input, secondInput]
      : [substitutedSingle, substitutedSecond],
    expectedSubstituted,
  };
}

oracleProperty({
  id: "P2 templates detect variables accurately and substitute or cancel cleanly",
  owns: [
    "src/template.ts#findTemplateVars",
    "src/template.ts#hasTemplateVars",
    "src/template.ts#resolveTemplates",
    "src/template.ts#resolveRecordTemplates",
    "src/template.ts#resolveArrayTemplates",
    "src/template.ts#substituteTemplatePlaceholders",
  ],
  law: {
    statement:
      "hasTemplateVars agrees with findTemplateVars.length > 0 for records and arrays; findTemplateVars returns every variable occurrence in order; resolveTemplates prompts once per unique variable in first-occurrence order, inserts answers literally without interpreting $ replacement patterns or re-scanning inserted placeholders, and aborts cleanly with cancelled: true and original values on symbol cancel; resolveRecordTemplates and resolveArrayTemplates reuse answers across all entries in one call; substituteTemplatePlaceholders replaces every placeholder literally.",
    authority: "tests/template.test.ts and src/template.ts (issue #156).",
    limits:
      "Covers non-nested ${VAR} placeholders; cross-list reuse across separate CLI flags (--header vs --env) is outside template.ts.",
  },
  histories: {
    arbitrary: templateArb,
    runs: 40,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P2_STATES),
    measured: [],
    constructed: [
      {
        name: "no template variables",
        enters: [P2_STATES.noVars],
        build: () => ({
          vars: [],
          secondVars: [],
          prefix: "https://",
          suffix: "/mcp",
          answerKind: "plain" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "single variable",
        enters: [P2_STATES.singleVar],
        build: () => ({
          vars: ["TOKEN"],
          secondVars: [],
          prefix: "Bearer ",
          suffix: "",
          answerKind: "plain" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "multiple variables",
        enters: [P2_STATES.multiVar],
        build: () => ({
          vars: ["HOST", "PORT"],
          secondVars: [],
          prefix: "https://",
          suffix: "/mcp",
          answerKind: "plain" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "repeated variable within one value and across entries",
        enters: [
          P2_STATES.multiVar,
          P2_STATES.repeatedVar,
          P2_STATES.sharedAcrossEntries,
        ],
        build: () => ({
          vars: ["API_KEY", "API_KEY", "TOKEN"],
          secondVars: ["API_KEY", "HOST"],
          prefix: "Bearer ",
          suffix: "",
          answerKind: "plain" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "dollar replacement patterns inserted literally",
        enters: [P2_STATES.singleVar, P2_STATES.dollarAnswer],
        build: () => ({
          vars: ["TOKEN"],
          secondVars: ["TOKEN"],
          prefix: "Bearer ",
          suffix: "",
          answerKind: "dollar-patterns" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "placeholder in answer not re-substituted",
        enters: [P2_STATES.multiVar, P2_STATES.placeholderAnswer],
        build: () => ({
          vars: ["API_KEY", "TOKEN"],
          secondVars: [],
          prefix: "plain-",
          suffix: "",
          answerKind: "placeholder-text" as const,
          cancelAt: "none" as const,
        }),
      },
      {
        name: "cancelled first prompt preserves original",
        enters: [P2_STATES.singleVar, P2_STATES.cancelled],
        build: () => ({
          vars: ["API_KEY"],
          secondVars: [],
          prefix: "Bearer ",
          suffix: "",
          answerKind: "plain" as const,
          cancelAt: "first" as const,
        }),
      },
      {
        name: "cancelled second prompt preserves original",
        enters: [P2_STATES.multiVar, P2_STATES.cancelled],
        build: () => ({
          vars: ["HOST", "PORT"],
          secondVars: ["TOKEN"],
          prefix: "https://",
          suffix: "/mcp",
          answerKind: "plain" as const,
          cancelAt: "second" as const,
        }),
      },
    ],
  },
  resolve: buildTemplateInput,
  model: (plan) => ({
    threw: false,
    hasRecord: plan.batchUnique.length > 0,
    hasArray: plan.batchUnique.length > 0,
    found: [...plan.vars],
    prompted: plan.singleCancels
      ? plan.singleUnique.slice(0, plan.cancelIndex + 1)
      : [...plan.singleUnique],
    resolved: plan.expectedOutput,
    cancelled: plan.singleCancels,
    recordPrompted: plan.batchCancels
      ? plan.batchUnique.slice(0, plan.cancelIndex + 1)
      : [...plan.batchUnique],
    recordResolved: plan.expectedRecordResolved,
    recordCancelled: plan.batchCancels,
    arrayPrompted: plan.batchCancels
      ? plan.batchUnique.slice(0, plan.cancelIndex + 1)
      : [...plan.batchUnique],
    arrayResolved: plan.expectedArrayResolved,
    arrayCancelled: plan.batchCancels,
    substituted: plan.expectedSubstituted,
  }),
  reached: (plan) => [
    ...(plan.singleUnique.length === 0 ? [P2_STATES.noVars] : []),
    ...(plan.singleUnique.length === 1 ? [P2_STATES.singleVar] : []),
    ...(plan.singleUnique.length >= 2 ? [P2_STATES.multiVar] : []),
    ...(plan.hasRepeatedInSingle ? [P2_STATES.repeatedVar] : []),
    ...(plan.hasSharedAcrossEntries ? [P2_STATES.sharedAcrossEntries] : []),
    ...(plan.singleUnique.length > 0 &&
    !plan.singleCancels &&
    plan.answerKind === "dollar-patterns"
      ? [P2_STATES.dollarAnswer]
      : []),
    ...(plan.singleUnique.length >= 2 &&
    !plan.singleCancels &&
    plan.answerKind === "placeholder-text"
      ? [P2_STATES.placeholderAnswer]
      : []),
    ...(plan.singleCancels || plan.batchCancels ? [P2_STATES.cancelled] : []),
  ],
  driver: async (plan, observe) => {
    try {
      const found = findTemplateVars(plan.input);
      const hasRecord = hasTemplateVars({
        first: plan.input,
        second: plan.secondInput,
      });
      const hasArray = hasTemplateVars([plan.input, plan.secondInput]);
      const makeAsk = (log: Array<string>) => async (varName: string) => {
        const idx = log.length;
        log.push(varName);
        if (plan.cancelIndex >= 0 && idx === plan.cancelIndex) {
          return Symbol("cancel");
        }
        return plan.values[varName] ?? "";
      };
      const prompted: Array<string> = [];
      const res = await resolveTemplates(plan.input, makeAsk(prompted));
      const recordPrompted: Array<string> = [];
      const recRes = await resolveRecordTemplates(
        { first: plan.input, second: plan.secondInput },
        makeAsk(recordPrompted),
      );
      const arrayPrompted: Array<string> = [];
      const arrRes = await resolveArrayTemplates(
        [plan.input, plan.secondInput],
        makeAsk(arrayPrompted),
      );
      const substituted = substituteTemplatePlaceholders(
        plan.input,
        plan.placeholder,
      );
      observe("tpl", {
        threw: false,
        hasRecord,
        hasArray,
        found,
        prompted,
        resolved: res.resolved,
        cancelled: res.cancelled,
        recordPrompted,
        recordResolved: recRes.resolved,
        recordCancelled: recRes.cancelled,
        arrayPrompted,
        arrayResolved: arrRes.resolved,
        arrayCancelled: arrRes.cancelled,
        substituted,
      });
    } catch (err) {
      observe("tpl", {
        threw: true,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
  timeout: TIMEOUT,
  work: { ratio: 1 },
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "tpl")?.value;
    return (
      differs(
        "templates",
        "P2 template extraction and substitution",
        actual,
        expected,
        "template resolution disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "variable prompted twice",
      law: "P2 template extraction and substitution",
      history: { constructed: "single variable" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tpl"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  prompted: ["TOKEN", "TOKEN"],
                },
              }
            : o,
        ),
    },
    {
      name: "dollar pattern collapsed in resolved string",
      law: "P2 template extraction and substitution",
      history: {
        constructed: "dollar replacement patterns inserted literally",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "tpl"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  resolved: "Bearer val$0${TOKEN}token",
                },
              }
            : o,
        ),
    },
  ],
});

type PkgArgMode =
  | "named-default"
  | "named-value"
  | "named-template"
  | "named-optional-empty"
  | "named-required-empty"
  | "named-missing-name"
  | "named-blank-name"
  | "positional-value"
  | "positional-default"
  | "positional-template"
  | "positional-repeated"
  | "positional-empty";

interface PkgArgHistory {
  readonly mode: PkgArgMode;
  readonly flagName: "port" | " --host " | "-p";
  readonly val: string;
  readonly cancelInteractive: boolean;
}

const EXPECTED_FLAGS: Record<PkgArgHistory["flagName"], string> = {
  port: "--port",
  " --host ": "--host",
  "-p": "-p",
};

const P3_STATES = {
  namedDefault: "named flag with default",
  namedValue: "named flag with literal value",
  namedTemplate: "named flag with template",
  namedOptionalEmpty: "optional named flag omitted",
  namedRequiredEmpty: "required named flag emits placeholder",
  namedInvalidMissing: "named arg with missing or blank name rejected",
  positionalValue: "positional argument with value",
  positionalDefault: "positional argument with default",
  positionalTemplate: "positional argument with template",
  positionalRepeated: "repeated comma-separated positional",
  positionalEmpty: "empty positional emits placeholder",
  interactiveCancelled: "interactive prompt cancelled",
} as const;

function buildPkgDefs(
  h: PkgArgHistory,
): Array<RegistryPackageArgumentDefinition> {
  switch (h.mode) {
    case "named-default":
      return [{ type: "named", name: h.flagName, default: h.val }];
    case "named-value":
      return [{ type: "named", name: h.flagName, value: h.val }];
    case "named-template":
      return [{ type: "named", name: h.flagName, value: `pre-\${VAR}-post` }];
    case "named-optional-empty":
      return [{ type: "named", name: h.flagName, isRequired: false }];
    case "named-required-empty":
      return [{ type: "named", name: h.flagName, isRequired: true }];
    case "named-missing-name":
      return [
        { type: "positional", isRequired: true },
        { type: "named", value: h.val },
      ];
    case "named-blank-name":
      return [{ type: "named", name: "   ", value: h.val }];
    case "positional-value":
      return [{ type: "positional", value: h.val }];
    case "positional-default":
      return [{ type: "positional", default: h.val }];
    case "positional-template":
      return [{ type: "positional", value: `dir/\${VAR}` }];
    case "positional-repeated":
      return [
        { type: "positional", value: `${h.val}, extra `, isRepeated: true },
      ];
    case "positional-empty":
      return [{ type: "positional", isRequired: true }];
  }
}

function modelPkgArg(h: PkgArgHistory) {
  if (h.mode === "named-missing-name" || h.mode === "named-blank-name") {
    const idx = h.mode === "named-missing-name" ? 1 : 0;
    const expectedMsg = `packageArguments[${idx}] has type "named" but no name`;
    return {
      defsCount: h.mode === "named-missing-name" ? 2 : 1,
      assertError: expectedMsg,
      nonInteractiveError: expectedMsg,
      interactiveError: expectedMsg,
      interactivePromptLabels: [] as Array<string>,
      nonInteractive: null as Array<string> | null,
      interactive: null as
        | { cancelled: true }
        | { cancelled: false; argv: Array<string> }
        | null,
    };
  }

  const flag = EXPECTED_FLAGS[h.flagName];
  const ph = "<your-variable-value-here>";
  let nonInteractive: Array<string>;
  let interactiveResolved: Array<string>;
  let interactivePromptLabels: Array<string>;

  switch (h.mode) {
    case "named-default":
      nonInteractive = [flag, h.val];
      interactiveResolved = [flag, "prompted"];
      interactivePromptLabels = [`Flag ${flag}`];
      break;
    case "named-value":
      nonInteractive = [flag, h.val];
      interactiveResolved = [flag, h.val];
      interactivePromptLabels = [];
      break;
    case "named-template":
      nonInteractive = [flag, `pre-${ph}-post`];
      interactiveResolved = [flag, "pre-prompted-post"];
      interactivePromptLabels = [`Flag ${flag} (VAR)`];
      break;
    case "named-optional-empty":
      nonInteractive = [];
      interactiveResolved = [flag, "prompted"];
      interactivePromptLabels = [`Flag ${flag}`];
      break;
    case "named-required-empty":
      nonInteractive = [flag, ph];
      interactiveResolved = [flag, "prompted"];
      interactivePromptLabels = [`Flag ${flag}`];
      break;
    case "positional-value":
      nonInteractive = [h.val];
      interactiveResolved = [h.val];
      interactivePromptLabels = [];
      break;
    case "positional-default":
      nonInteractive = [h.val];
      interactiveResolved = [h.val];
      interactivePromptLabels = [];
      break;
    case "positional-template":
      nonInteractive = [`dir/${ph}`];
      interactiveResolved = ["dir/prompted"];
      interactivePromptLabels = ["Positional argument #1 (VAR)"];
      break;
    case "positional-repeated":
      nonInteractive = [h.val, "extra"];
      interactiveResolved = [h.val, "extra"];
      interactivePromptLabels = [];
      break;
    case "positional-empty":
      nonInteractive = [ph];
      interactiveResolved = ["prompted"];
      interactivePromptLabels = ["Positional argument #1"];
      break;
  }

  const cancelled = h.cancelInteractive && interactivePromptLabels.length > 0;
  return {
    defsCount: 1,
    assertError: null as string | null,
    nonInteractiveError: null as string | null,
    interactiveError: null as string | null,
    interactivePromptLabels,
    nonInteractive,
    interactive: cancelled
      ? ({ cancelled: true } as const)
      : ({ cancelled: false, argv: interactiveResolved } as const),
  };
}

oracleProperty({
  id: "P3 packageArguments builds deterministic argv for non-interactive and interactive modes",
  owns: [
    "src/package-arguments.ts#assertNamedArgumentsHaveNames",
    "src/package-arguments.ts#buildPackageArgumentsArgvNonInteractive",
    "src/package-arguments.ts#buildPackageArgumentsArgvInteractive",
    "src/package-arguments.ts#definitionsFromPackage",
    "src/package-arguments.ts#normalizeNamedFlag",
    "src/package-arguments.ts#isNamedArg",
  ],
  law: {
    statement:
      "buildPackageArgumentsArgvNonInteractive and buildPackageArgumentsArgvInteractive emit normalized flags for named args, split repeated positionals on commas, expand templates or emit '<your-variable-value-here>' for required/positional gaps, omit unset optional named args non-interactively, return cancelled: true when a prompt returns a symbol, and throw with the offending index before prompting when a named argument has a missing or blank name.",
    authority:
      "tests/package-arguments.test.ts and src/package-arguments.ts (issue #161).",
    limits:
      "Covers single-argument valid cases and invalid unnamed named arguments.",
  },
  histories: {
    arbitrary: fc.record<PkgArgHistory>({
      mode: fc.constantFrom<PkgArgMode>(
        "named-default",
        "named-value",
        "named-template",
        "named-optional-empty",
        "named-required-empty",
        "named-missing-name",
        "named-blank-name",
        "positional-value",
        "positional-default",
        "positional-template",
        "positional-repeated",
        "positional-empty",
      ),
      flagName: fc.constantFrom(
        "port" as const,
        " --host " as const,
        "-p" as const,
      ),
      val: fc.constantFrom("8080", "localhost", "/tmp/db"),
      cancelInteractive: fc.boolean(),
    }),
    runs: 35,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P3_STATES),
    measured: [],
    constructed: [
      {
        name: "named flag with default",
        enters: [P3_STATES.namedDefault],
        build: () => ({
          mode: "named-default",
          flagName: "port",
          val: "8080",
          cancelInteractive: false,
        }),
      },
      {
        name: "named flag with literal value",
        enters: [P3_STATES.namedValue],
        build: () => ({
          mode: "named-value",
          flagName: " --host ",
          val: "localhost",
          cancelInteractive: false,
        }),
      },
      {
        name: "named flag with template cancelled",
        enters: [P3_STATES.namedTemplate, P3_STATES.interactiveCancelled],
        build: () => ({
          mode: "named-template",
          flagName: "-p",
          val: "8080",
          cancelInteractive: true,
        }),
      },
      {
        name: "optional named flag omitted",
        enters: [P3_STATES.namedOptionalEmpty],
        build: () => ({
          mode: "named-optional-empty",
          flagName: "port",
          val: "8080",
          cancelInteractive: false,
        }),
      },
      {
        name: "required named flag emits placeholder",
        enters: [P3_STATES.namedRequiredEmpty],
        build: () => ({
          mode: "named-required-empty",
          flagName: " --host ",
          val: "localhost",
          cancelInteractive: false,
        }),
      },
      {
        name: "named argument with missing name throws before prompting",
        enters: [P3_STATES.namedInvalidMissing],
        build: () => ({
          mode: "named-missing-name",
          flagName: "port",
          val: "8080",
          cancelInteractive: false,
        }),
      },
      {
        name: "named argument with blank name throws before prompting",
        enters: [P3_STATES.namedInvalidMissing],
        build: () => ({
          mode: "named-blank-name",
          flagName: "port",
          val: "8080",
          cancelInteractive: false,
        }),
      },
      {
        name: "positional value",
        enters: [P3_STATES.positionalValue],
        build: () => ({
          mode: "positional-value",
          flagName: "port",
          val: "/tmp/db",
          cancelInteractive: false,
        }),
      },
      {
        name: "positional default",
        enters: [P3_STATES.positionalDefault],
        build: () => ({
          mode: "positional-default",
          flagName: "port",
          val: "/tmp/db",
          cancelInteractive: false,
        }),
      },
      {
        name: "positional template",
        enters: [P3_STATES.positionalTemplate],
        build: () => ({
          mode: "positional-template",
          flagName: "port",
          val: "/tmp/db",
          cancelInteractive: false,
        }),
      },
      {
        name: "positional repeated",
        enters: [P3_STATES.positionalRepeated],
        build: () => ({
          mode: "positional-repeated",
          flagName: "port",
          val: "/tmp/db",
          cancelInteractive: false,
        }),
      },
      {
        name: "positional empty",
        enters: [P3_STATES.positionalEmpty],
        build: () => ({
          mode: "positional-empty",
          flagName: "port",
          val: "/tmp/db",
          cancelInteractive: false,
        }),
      },
    ],
  },
  resolve: (h) => h,
  model: modelPkgArg,
  reached: (h) => {
    const modeState: Record<PkgArgMode, string> = {
      "named-default": P3_STATES.namedDefault,
      "named-value": P3_STATES.namedValue,
      "named-template": P3_STATES.namedTemplate,
      "named-optional-empty": P3_STATES.namedOptionalEmpty,
      "named-required-empty": P3_STATES.namedRequiredEmpty,
      "named-missing-name": P3_STATES.namedInvalidMissing,
      "named-blank-name": P3_STATES.namedInvalidMissing,
      "positional-value": P3_STATES.positionalValue,
      "positional-default": P3_STATES.positionalDefault,
      "positional-template": P3_STATES.positionalTemplate,
      "positional-repeated": P3_STATES.positionalRepeated,
      "positional-empty": P3_STATES.positionalEmpty,
    };
    const prompts =
      h.mode === "named-default" ||
      h.mode === "named-template" ||
      h.mode === "named-optional-empty" ||
      h.mode === "named-required-empty" ||
      h.mode === "positional-template" ||
      h.mode === "positional-empty";
    return [
      modeState[h.mode],
      ...(h.cancelInteractive && prompts
        ? [P3_STATES.interactiveCancelled]
        : []),
    ];
  },
  driver: async (plan, observe) => {
    const defs = definitionsFromPackage({
      packageArguments: buildPkgDefs(plan),
    });
    let assertError: string | null = null;
    try {
      assertNamedArgumentsHaveNames(defs);
    } catch (err) {
      assertError = err instanceof Error ? err.message : String(err);
    }

    let nonInteractive: Array<string> | null = null;
    let nonInteractiveError: string | null = null;
    try {
      nonInteractive = buildPackageArgumentsArgvNonInteractive(defs);
    } catch (err) {
      nonInteractiveError = err instanceof Error ? err.message : String(err);
    }

    let interactive:
      | { cancelled: true }
      | { cancelled: false; argv: Array<string> }
      | null = null;
    let interactiveError: string | null = null;
    const interactivePromptLabels: Array<string> = [];
    try {
      interactive = await buildPackageArgumentsArgvInteractive(
        defs,
        async (ctx) => {
          interactivePromptLabels.push(ctx.label);
          return plan.cancelInteractive ? Symbol("cancel") : "prompted";
        },
      );
    } catch (err) {
      interactiveError = err instanceof Error ? err.message : String(err);
    }

    observe("pkg", {
      defsCount: defs.length,
      assertError,
      nonInteractiveError,
      interactiveError,
      interactivePromptLabels,
      nonInteractive,
      interactive,
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "pkg")?.value;
    return (
      differs(
        "packageArguments",
        "P3 packageArguments argv",
        actual,
        expected,
        "packageArguments output disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "missing required arg omitted from argv",
      law: "P3 packageArguments argv",
      history: { constructed: "required named flag emits placeholder" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pkg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  nonInteractive: [],
                },
              }
            : o,
        ),
    },
    {
      name: "unnamed named arg emits bare -- instead of throwing",
      law: "P3 packageArguments argv",
      history: {
        constructed: "named argument with blank name throws before prompting",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "pkg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  nonInteractiveError: null,
                  nonInteractive: ["--", "8080"],
                },
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P4: find.ts registry entries, install names, and template URLs
//
// `find` lists a registry entry only when it can install it, from a remote or
// from an npm package; an entry with neither, such as an oci-only or a
// pypi-only server, is dropped (tests/find.test.ts, "searchRegistry filters
// out non-installable entries (no npm package and no remotes)"). The install
// name is the lowercased title when the entry has one (tests/find.test.ts,
// "uses lowercased title when present"). Without a title, the name comes from
// the registry id: CHANGELOG 2.8.0 says "Only a leading `com.` is now
// removed", so `com.intercom/mcp` installs as `intercom` and
// `io.github.commerce/tool` as `io-github-commerce-tool`. tests/find.test.ts
// adds that every `mcp` goes too, inside a word as well (`com.neon.mcp` →
// `neon`, `commcp.foo/bar` → `com-foo-bar`), that an id made only of those
// words keeps all of them (`com.mcp` → `com-mcp`), and that an id with no
// letters or digits installs as `server`. toEntry returns a
// RegistryServerEntry, whose type requires a name, description, and version,
// so a null item, an item without a server, or a server without one of them
// gives null. searchRegistry passes every element of a registry's unvalidated
// `servers` array to toEntry and drops that registry's results when it
// throws, so the check fails on a throw even where a limit leaves the result
// open.
//
// The model reads the id as its alphanumeric runs: the leading `com` run is
// dropped when the id starts with `com.`, `mcp` is removed from every run,
// and the runs left are joined with `-`.
//
// Two kinds of history feed it. Generated entries vary the id, the title
// (padded and blank ones included), which of name, description, and version
// are missing or empty, the install targets (remote, npm, both with an oci
// package listed first, oci-only, pypi-only, an empty remote list, nothing),
// and a remote URL template. The registry pass runs every entry of the
// bundled registry.json through toEntry and resolves each parsed entry twice:
// with its title, and without it, so the untitled rule also sees the
// 1,500-odd real registry ids. The driver observes the parsed entry as data,
// the resolved names, and the substituted URL, recording a throw in place of
// a value; the check compares each with the model, and where a limit leaves
// the answer open it fails only on a throw.

type FindTarget =
  | "remote"
  | "npm"
  | "remote+npm"
  | "oci"
  | "pypi"
  | "empty-remotes"
  | "none";

const ABSENT_FIELDS = [
  "null-item",
  "no-server",
  "no-name",
  "no-description",
  "no-version",
] as const;

const INCOMPLETE_FIELDS = [
  ...ABSENT_FIELDS,
  "empty-name",
  "empty-description",
  "empty-version",
] as const;

type FindFields = "complete" | (typeof INCOMPLETE_FIELDS)[number];

interface FindHistory {
  readonly domain: string;
  readonly slug: string;
  readonly title: string | undefined;
  readonly fields: FindFields;
  readonly target: FindTarget;
  readonly varKey: string;
  readonly varVal: string;
  readonly provideValue: boolean;
  readonly checkRegistry: boolean;
}

const P4_LAW = "P4 find helpers";

const P4_STATES = {
  resolvedUrl: "own template URL key substituted",
  emptyOwnValue: "empty own template URL value stays as placeholder",
  unsetProtoKey: "unset Object.prototype key stays as placeholder",
  titledSlug: "slug title names the server",
  nonSlugTitle: "title that is not a slug names the server lowercased",
  comDomain: "untitled: leading com. dropped while inner com kept",
  mcpInToken: "untitled: mcp removed from inside a longer token",
  fallbackTokens: "untitled: id of only com and mcp keeps every token",
  fallbackServer: "untitled: id without letters or digits falls back to server",
  npmOnly: "npm-only entry parsed with its npm package",
  hybrid: "remote and npm entry parsed with the npm package",
  noTarget: "entry without a remote or package returns null",
  ociOnly: "oci-only entry returns null",
  pypiOnly: "pypi-only entry returns null",
  absentField:
    "null item, item without a server, or entry without a name, description, or version returns null",
  emptyField:
    "entry with an empty name, description, or version returns (result under a limit)",
  registryChecked: "every bundled registry.json entry checked",
} as const;

const P4_MEASURED = {
  blankOrPaddedTitle: "blank or padded title (limit)",
} as const;

type LooseServer = NonNullable<RegistryServerListItem["server"]>;

type RegistryServer = LooseServer & {
  readonly name: string;
  readonly description: string;
  readonly version: string;
};

function isRegistryServer(value: unknown): value is RegistryServer {
  if (typeof value !== "object" || value === null) return false;
  const { name, description, version } = value as Record<string, unknown>;
  return (
    typeof name === "string" &&
    typeof description === "string" &&
    typeof version === "string"
  );
}

const BUNDLED_REGISTRY: ReadonlyArray<RegistryServer> = (() => {
  const raw: unknown = JSON.parse(
    readFileSync(join(process.cwd(), "registry.json"), "utf-8"),
  );
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("Expected registry.json to be a non-empty JSON array");
  }
  return raw.map((item: unknown, index) => {
    const server =
      typeof item === "object" && item !== null && "server" in item
        ? item.server
        : undefined;
    if (!isRegistryServer(server)) {
      throw new Error(
        `registry.json entry ${index} lacks a server name, description, or version`,
      );
    }
    return server;
  });
})();

const PROTO_KEYS = new Set([
  "constructor",
  "toString",
  "hasOwnProperty",
  "__proto__",
]);

// An expectation the law owes, or a limit under which the law owes only that
// the call returns.
type Owed<T> =
  | { readonly kind: "owed"; readonly value: T }
  | { readonly kind: "open"; readonly limit: string };

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

function idTokens(id: string): Array<string> {
  return id.toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

function idName(id: string): string {
  const tokens = idTokens(id);
  const afterCom = id.toLowerCase().startsWith("com.")
    ? tokens.slice(1)
    : tokens;
  const named = afterCom
    .map((token) => token.replaceAll("mcp", ""))
    .filter((token) => token.length > 0);
  const chosen = named.length > 0 ? named : tokens;
  return chosen.length > 0 ? chosen.join("-") : "server";
}

function expectedServerName(
  id: string,
  title: string | undefined,
): Owed<string> {
  if (title === undefined) return { kind: "owed", value: idName(id) };
  return title.length > 0 && title.trim() === title
    ? { kind: "owed", value: title.toLowerCase() }
    : { kind: "open", limit: P4_MEASURED.blankOrPaddedTitle };
}

function expectedEntry(
  server: LooseServer,
): Owed<Record<string, unknown> | null> {
  const { name, description, version } = server;
  if (
    name === undefined ||
    description === undefined ||
    version === undefined
  ) {
    return { kind: "owed", value: null };
  }
  if (!name || !description || !version) {
    return { kind: "open", limit: P4_STATES.emptyField };
  }
  const npm = (server.packages ?? []).find((pkg) => pkg.registryType === "npm");
  if (!npm && (server.remotes ?? []).length === 0) {
    return { kind: "owed", value: null };
  }
  return {
    kind: "owed",
    value: {
      name: server.name,
      ...(server.title !== undefined ? { title: server.title } : {}),
      description: server.description,
      version: server.version,
      ...(server.repository?.url !== undefined
        ? { repositoryUrl: server.repository.url }
        : {}),
      ...(server.remotes !== undefined ? { remotes: server.remotes } : {}),
      ...(npm !== undefined ? { package: npm } : {}),
    },
  };
}

function threw(actual: unknown): boolean {
  return typeof actual === "object" && actual !== null && "threw" in actual;
}

// The value the check compares: under a limit any returned value becomes the
// expectation itself, and a recorded throw stays a mismatch.
function admitted<T>(actual: unknown, expected: Owed<T>): unknown {
  return expected.kind === "owed" || threw(actual) ? actual : expected;
}

function owedView<T>(expected: Owed<T>): unknown {
  return expected.kind === "owed" ? expected.value : expected;
}

const TEMPLATE_URL = (key: string) => `https://{${key}}.example.test/mcp`;

const FIND_REMOTE = (key: string): RegistryRemoteDefinition => ({
  type: "streamable-http",
  url: TEMPLATE_URL(key),
});
const FIND_PACKAGES: Record<"npm" | "oci" | "pypi", RegistryPackageDefinition> =
  {
    npm: {
      registryType: "npm",
      identifier: "@acme/mcp-server",
      transport: { type: "stdio" },
    },
    oci: {
      registryType: "oci",
      identifier: "ghcr.io/acme/mcp",
      transport: { type: "stdio" },
    },
    pypi: {
      registryType: "pypi",
      identifier: "acme-mcp",
      transport: { type: "stdio" },
    },
  };

function findServer(h: FindHistory): LooseServer {
  const remote = FIND_REMOTE(h.varKey);
  const required = {
    name: `${h.domain}/${h.slug}`,
    description: "Test MCP",
    version: "1.0.0",
  };
  const fields: Record<FindFields, Partial<typeof required>> = {
    complete: required,
    "null-item": required,
    "no-server": required,
    "no-name": { ...required, name: undefined },
    "empty-name": { ...required, name: "" },
    "no-description": { ...required, description: undefined },
    "empty-description": { ...required, description: "" },
    "no-version": { ...required, version: undefined },
    "empty-version": { ...required, version: "" },
  };
  const targets: Record<
    FindTarget,
    Pick<RegistryServer, "remotes" | "packages">
  > = {
    remote: { remotes: [remote] },
    npm: { packages: [FIND_PACKAGES.npm] },
    "remote+npm": {
      remotes: [remote],
      packages: [FIND_PACKAGES.oci, FIND_PACKAGES.npm],
    },
    oci: { packages: [FIND_PACKAGES.oci] },
    pypi: { packages: [FIND_PACKAGES.pypi] },
    "empty-remotes": { remotes: [] },
    none: {},
  };
  const { name, description, version } = fields[h.fields];
  return {
    ...(name !== undefined ? { name } : {}),
    ...(h.title !== undefined ? { title: h.title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(version !== undefined ? { version } : {}),
    repository: { url: "https://github.com/acme/mcp" },
    ...targets[h.target],
  };
}

// resolveServerName takes a parsed entry, so the driver calls it only when
// the id, description, and version are all strings.
function nameInput(server: LooseServer, title: string | undefined) {
  const { name, description, version } = server;
  return name !== undefined &&
    description !== undefined &&
    version !== undefined
    ? { name, title, description, version }
    : undefined;
}

// A registry response is parsed JSON, so its `servers` array can hold null
// even though RegistryServerListItem does not admit it.
function findItem(h: FindHistory): RegistryServerListItem {
  if (h.fields === "null-item") {
    const { servers }: { servers: Array<RegistryServerListItem> } =
      JSON.parse('{"servers":[null]}');
    const [item] = servers;
    if (item === undefined) throw new Error("expected one parsed item");
    return item;
  }
  return h.fields === "no-server" ? {} : { server: findServer(h) };
}

function findNameInput(h: FindHistory) {
  if (h.fields === "null-item") return undefined;
  const { server } = findItem(h);
  return server === undefined ? undefined : nameInput(server, h.title);
}

function attempt(call: () => unknown): unknown {
  try {
    return call();
  } catch (err) {
    return { threw: err instanceof Error ? err.message : String(err) };
  }
}

interface RegistryRow {
  readonly entry: Owed<Record<string, unknown> | null>;
  readonly titledName: Owed<string> | null;
  readonly untitledName: Owed<string> | null;
}

function expectedRegistryRow(server: RegistryServer): RegistryRow {
  const entry = expectedEntry(server);
  const parsed = entry.kind === "owed" && entry.value !== null;
  return {
    entry,
    titledName: parsed ? expectedServerName(server.name, server.title) : null,
    untitledName: parsed ? expectedServerName(server.name, undefined) : null,
  };
}

function rowVerdict(index: number, actual: unknown, expected: RegistryRow) {
  const row =
    typeof actual === "object" && actual !== null
      ? (actual as Record<string, unknown>)
      : {};
  return differs(
    "registry",
    P4_LAW,
    {
      index,
      entry: admitted(row.entry, expected.entry),
      titledName:
        expected.titledName === null
          ? row.titledName
          : admitted(row.titledName, expected.titledName),
      untitledName:
        expected.untitledName === null
          ? row.untitledName
          : admitted(row.untitledName, expected.untitledName),
    },
    {
      index,
      entry: owedView(expected.entry),
      titledName:
        expected.titledName === null ? null : owedView(expected.titledName),
      untitledName:
        expected.untitledName === null ? null : owedView(expected.untitledName),
    },
    "bundled registry entry parsed or named differently",
  );
}

function observed(trace: ReadonlyArray<Observation>, checkpoint: string) {
  return trace.find((o) => o.checkpoint === checkpoint)?.value;
}

function reachedFind(
  h: FindHistory,
  entry: Owed<unknown>,
  name: Owed<string> | null,
): Array<string> {
  const input = findNameInput(h);
  const id = input?.name ?? "";
  const tokens = idTokens(id);
  const afterCom = id.toLowerCase().startsWith("com.")
    ? tokens.slice(1)
    : tokens;
  const untitled = input !== undefined && h.title === undefined;
  const title = h.title ?? "";
  const titled = name?.kind === "owed" && title.length > 0;
  const complete = h.fields === "complete";
  return [
    ...(h.checkRegistry ? [P4_STATES.registryChecked] : []),
    ...(h.provideValue && h.varVal.length > 0 ? [P4_STATES.resolvedUrl] : []),
    ...(h.provideValue && h.varVal.length === 0
      ? [P4_STATES.emptyOwnValue]
      : []),
    ...(!h.provideValue && PROTO_KEYS.has(h.varKey)
      ? [P4_STATES.unsetProtoKey]
      : []),
    ...(titled && SLUG.test(title.toLowerCase()) ? [P4_STATES.titledSlug] : []),
    ...(titled && !SLUG.test(title.toLowerCase())
      ? [P4_STATES.nonSlugTitle]
      : []),
    ...(untitled &&
    id.startsWith("com.") &&
    afterCom.some((t) => t.includes("com"))
      ? [P4_STATES.comDomain]
      : []),
    ...(untitled && afterCom.some((t) => t !== "mcp" && t.includes("mcp"))
      ? [P4_STATES.mcpInToken]
      : []),
    ...(untitled &&
    tokens.length > 0 &&
    afterCom.every((t) => t.replaceAll("mcp", "") === "")
      ? [P4_STATES.fallbackTokens]
      : []),
    ...(untitled && tokens.length === 0 ? [P4_STATES.fallbackServer] : []),
    ...(complete && h.target === "npm" ? [P4_STATES.npmOnly] : []),
    ...(complete && h.target === "remote+npm" ? [P4_STATES.hybrid] : []),
    ...(complete && (h.target === "empty-remotes" || h.target === "none")
      ? [P4_STATES.noTarget]
      : []),
    ...(complete && h.target === "oci" ? [P4_STATES.ociOnly] : []),
    ...(complete && h.target === "pypi" ? [P4_STATES.pypiOnly] : []),
    ...(h.fields === "null-item" || h.fields.startsWith("no-")
      ? [P4_STATES.absentField]
      : []),
    ...(entry.kind === "open" ? [entry.limit] : []),
    ...(name?.kind === "open" ? [name.limit] : []),
  ];
}

oracleProperty({
  id: "P4 find helpers parse installable registry entries, name servers, and substitute template URLs",
  owns: [
    "src/find.ts#toEntry",
    "src/find.ts#resolveServerName",
    "src/find.ts#resolveTemplateUrl",
  ],
  law: {
    statement:
      "toEntry returns null for a registry item that is null, has no server, or has a server lacking a name, description, or version, returns without throwing for one where any of them is empty, and for every entry with all three non-empty returns the entry with its npm package when it has a remote or an npm package, and null when it has neither, so an oci-only or pypi-only entry gives null; resolveServerName returns the lowercased title when the entry has a non-blank title without leading or trailing whitespace, and for an untitled entry lowercases the registry id, drops a leading 'com.', removes every 'mcp' substring, and joins the remaining alphanumeric runs with '-', falling back to all of the id's alphanumeric runs and then to 'server'; resolveTemplateUrl substitutes only non-empty own keys of values, so unset Object.prototype names and empty values stay placeholders. This holds for generated entries and for every entry of the bundled registry.json, with and without its title.",
    authority:
      "tests/find.test.ts ('searchRegistry filters out non-installable entries (no npm package and no remotes)', 'resolveServerName uses lowercased title when present', 'resolveServerName removes com and mcp from fallback name', 'resolveServerName strips only a leading com. prefix', whose cases include `commcp.foo/bar` → `com-foo-bar`, 'resolveServerName returns 'server' as ultimate fallback', 'resolveTemplateUrl leaves Object.prototype names and empty values as placeholders'); CHANGELOG.md 2.8.0 ('Only a leading `com.` is now removed, so `com.intercom/mcp` installs as `intercom` ... and `io.github.commerce/tool` as `io-github-commerce-tool`'; '`find` no longer fills remote URL placeholders such as `{constructor}` or `{toString}` with JavaScript built-ins'); README.md and web/content/docs/02-cli/02-find.mdx ('-n, --name' defaults to the selected catalog entry name); src/find.ts, where toEntry returns RegistryServerEntry | null and the exported RegistryServerEntry type requires name, description, and version as strings.",
    limits:
      "Entries from user-configured registries are not validated, and no test, doc, or CHANGELOG entry says whether toEntry should return null or an entry when the name, description, or version is an empty string: the code returns null, and the check owes only that toEntry returns (resolveServerName is still checked on such entries). Nor does any of them say how a blank or padded title names the server: the code trims it and falls back to the id when nothing is left, and the check owes only that resolveServerName returns.",
  },
  histories: {
    arbitrary: fc.record<FindHistory>({
      domain: fc.constantFrom(
        "io.neon",
        "dev.stripe",
        "com.intercom",
        "com.company",
        "com.postman",
        "io.github.commerce",
        "io.github.acme",
        "commcp.foo",
        "com.mcp",
        "---",
      ),
      slug: fc.constantFrom(
        "postgres",
        "mcp",
        "server",
        "bar-com",
        "postman-mcp-server",
        "smcp-gateway",
        "---",
      ),
      title: fc.option(
        fc.constantFrom(
          "Supabase",
          "Postman",
          "context7",
          "GitHub-Copilot",
          "Atlassian Rovo MCP Server",
          "1-2-3-Cook!",
          "  Neon Postgres  ",
          "\tSupabase\n",
          "",
          "   ",
        ),
        { nil: undefined, freq: 2 },
      ),
      fields: fc.oneof(
        { weight: 4, arbitrary: fc.constant<FindFields>("complete") },
        { weight: 1, arbitrary: fc.constantFrom(...INCOMPLETE_FIELDS) },
      ),
      target: fc.constantFrom<FindTarget>(
        "remote",
        "npm",
        "remote+npm",
        "oci",
        "pypi",
        "empty-remotes",
        "none",
      ),
      varKey: fc.constantFrom(
        "region",
        "tenant",
        "constructor",
        "toString",
        "hasOwnProperty",
        "__proto__",
      ),
      varVal: fc.constantFrom("us-east", "acme", ""),
      provideValue: fc.boolean(),
      // The registry pass reads the same bundled entries every time, so most
      // generated histories skip it to keep the file fast.
      checkRegistry: fc.oneof(
        { weight: 9, arbitrary: fc.constant(false) },
        { weight: 1, arbitrary: fc.constant(true) },
      ),
    }),
    runs: 30,
    fixedSeeds: [20261210],
    states: Object.values(P4_STATES),
    measured: Object.values(P4_MEASURED),
    constructed: [
      {
        name: "every bundled registry entry, with and without its title",
        enters: [P4_STATES.registryChecked, P4_STATES.resolvedUrl],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          varKey: "region",
          varVal: "us-east",
          provideValue: true,
          checkRegistry: true,
        }),
      },
      {
        name: "titled com.postman/postman-mcp-server is named by its title",
        enters: [P4_STATES.titledSlug],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "com.postman",
          slug: "postman-mcp-server",
          title: "Postman",
          checkRegistry: false,
        }),
      },
      {
        name: "com.intercom/mcp keeps intercom and leaves {constructor} unset",
        enters: [P4_STATES.comDomain, P4_STATES.unsetProtoKey],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "com.intercom",
          slug: "mcp",
          title: undefined,
          checkRegistry: false,
          varKey: "constructor",
          provideValue: false,
        }),
      },
      {
        name: "com.mcp/mcp keeps every token and an empty own value stays a placeholder",
        enters: [P4_STATES.fallbackTokens, P4_STATES.emptyOwnValue],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "com.mcp",
          slug: "mcp",
          title: undefined,
          checkRegistry: false,
          varKey: "region",
          varVal: "",
          provideValue: true,
        }),
      },
      {
        name: "punctuation-only id falls back to server",
        enters: [P4_STATES.fallbackServer],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "---",
          slug: "---",
          title: undefined,
          checkRegistry: false,
        }),
      },
      {
        name: "npm-only entry",
        enters: [P4_STATES.npmOnly],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          target: "npm",
          checkRegistry: false,
        }),
      },
      {
        name: "remote entry listing an oci package before its npm package",
        enters: [P4_STATES.hybrid],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          target: "remote+npm",
          checkRegistry: false,
        }),
      },
      {
        name: "oci-only entry",
        enters: [P4_STATES.ociOnly],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          target: "oci",
          checkRegistry: false,
        }),
      },
      {
        name: "pypi-only entry",
        enters: [P4_STATES.pypiOnly],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          target: "pypi",
          checkRegistry: false,
        }),
      },
      {
        name: "untitled commcp.foo/bar-com loses the mcp inside commcp",
        enters: [P4_STATES.mcpInToken],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "commcp.foo",
          slug: "bar-com",
          title: undefined,
          checkRegistry: false,
        }),
      },
      {
        name: "untitled io.github.acme/smcp-gateway loses the mcp inside smcp",
        enters: [P4_STATES.mcpInToken],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          domain: "io.github.acme",
          slug: "smcp-gateway",
          title: undefined,
          checkRegistry: false,
        }),
      },
      {
        name: "title 1-2-3-Cook! is lowercased as it is",
        enters: [P4_STATES.nonSlugTitle],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          title: "1-2-3-Cook!",
          checkRegistry: false,
        }),
      },
      ...ABSENT_FIELDS.map((fields) => ({
        name: `npm entry (${fields}) returns null`,
        enters: [P4_STATES.absentField],
        build: (base: FindHistory): FindHistory => ({
          ...base,
          fields,
          target: "npm",
          checkRegistry: false,
        }),
      })),
      {
        name: "npm entry with an empty description",
        enters: [P4_STATES.emptyField],
        build: (base): FindHistory => ({
          ...base,
          fields: "empty-description",
          target: "npm",
          checkRegistry: false,
        }),
      },
      {
        name: "empty remote list and no package",
        enters: [P4_STATES.noTarget],
        build: (base): FindHistory => ({
          ...base,
          fields: "complete",
          target: "empty-remotes",
          checkRegistry: false,
        }),
      },
    ],
  },
  resolve: (h) => h,
  // The generated entry, its name, and its URL come from the history alone;
  // the registry rows come from each bundled entry's own fields.
  model: (h) => {
    const server = h.fields === "null-item" ? undefined : findItem(h).server;
    const input = findNameInput(h);
    return {
      entry:
        server === undefined
          ? { kind: "owed" as const, value: null }
          : expectedEntry(server),
      name:
        input === undefined ? null : expectedServerName(input.name, h.title),
      url:
        h.provideValue && h.varVal.length > 0
          ? `https://${h.varVal}.example.test/mcp`
          : TEMPLATE_URL(h.varKey),
      registry: h.checkRegistry
        ? BUNDLED_REGISTRY.map(expectedRegistryRow)
        : [],
    };
  },
  reached: (h, _trace, expected) =>
    reachedFind(h, expected.entry, expected.name),
  driver: async (plan, observe) => {
    const asData = (value: unknown): unknown =>
      value === null ? null : JSON.parse(JSON.stringify(value));
    try {
      const item = findItem(plan);
      const values: Record<string, string> = {};
      if (plan.provideValue) {
        Object.defineProperty(values, plan.varKey, {
          value: plan.varVal,
          enumerable: true,
          configurable: true,
        });
      }
      const input = findNameInput(plan);
      observe("find", {
        entry: attempt(() => asData(toEntry(item))),
        name:
          input === undefined ? null : attempt(() => resolveServerName(input)),
        url: resolveTemplateUrl(TEMPLATE_URL(plan.varKey), values),
      });
      observe(
        "registry",
        plan.checkRegistry
          ? BUNDLED_REGISTRY.map((raw) => {
              const entry = toEntry({ server: raw });
              return {
                entry: asData(entry),
                titledName: entry ? resolveServerName(entry) : null,
                untitledName: entry
                  ? resolveServerName({ ...entry, title: undefined })
                  : null,
              };
            })
          : [],
      );
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const error = observed(trace, "error");
    if (error !== undefined) {
      return (
        differs("find", P4_LAW, error, undefined, "find helper threw") ?? pass
      );
    }
    const find = observed(trace, "find");
    const actual =
      typeof find === "object" && find !== null
        ? (find as Record<string, unknown>)
        : {};
    const findVerdict = differs(
      "find",
      P4_LAW,
      {
        entry: admitted(actual.entry, expected.entry),
        name:
          expected.name === null
            ? actual.name
            : admitted(actual.name, expected.name),
        url: actual.url,
      },
      {
        entry: owedView(expected.entry),
        name: expected.name === null ? null : owedView(expected.name),
        url: expected.url,
      },
      "find helper result differs",
    );
    if (findVerdict) return findVerdict;
    const registry = observed(trace, "registry");
    if (
      !Array.isArray(registry) ||
      registry.length !== expected.registry.length
    ) {
      return (
        differs(
          "registry",
          P4_LAW,
          Array.isArray(registry) ? registry.length : registry,
          expected.registry.length,
          "registry pass did not cover every bundled entry",
        ) ?? pass
      );
    }
    for (const [index, row] of expected.registry.entries()) {
      const verdict = rowVerdict(index, registry[index], row);
      if (verdict) return verdict;
    }
    return pass;
  },
  calibrations: [
    {
      name: "template URL left unreplaced",
      law: P4_LAW,
      history: {
        constructed: "every bundled registry entry, with and without its title",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  url: "https://{region}.example.test/mcp",
                },
              }
            : o,
        ),
    },
    {
      name: "prototype key filled with Object.prototype method",
      law: P4_LAW,
      history: {
        constructed:
          "com.intercom/mcp keeps intercom and leaves {constructor} unset",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  url: "https://function Object() { [native code] }.example.test/mcp",
                },
              }
            : o,
        ),
    },
    {
      name: "com stripped anywhere in the id names com.intercom/mcp inter",
      law: P4_LAW,
      history: {
        constructed:
          "com.intercom/mcp keeps intercom and leaves {constructor} unset",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  name: "inter",
                },
              }
            : o,
        ),
    },
    {
      name: "titled entry named from its id",
      law: P4_LAW,
      history: {
        constructed:
          "titled com.postman/postman-mcp-server is named by its title",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  name: "postman-server",
                },
              }
            : o,
        ),
    },
    {
      name: "oci-only entry parsed as installable",
      law: P4_LAW,
      history: { constructed: "oci-only entry" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  entry: { name: "oci-only" },
                },
              }
            : o,
        ),
    },
    {
      name: "pypi-only entry parsed as installable",
      law: P4_LAW,
      history: { constructed: "pypi-only entry" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  entry: { name: "pypi-only", package: FIND_PACKAGES.pypi },
                },
              }
            : o,
        ),
    },
    {
      name: "only whole mcp tokens removed from commcp.foo/bar-com",
      law: P4_LAW,
      history: {
        constructed: "untitled commcp.foo/bar-com loses the mcp inside commcp",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  name: "commcp-foo-bar-com",
                },
              }
            : o,
        ),
    },
    {
      name: "entry without a version parsed as installable",
      law: P4_LAW,
      history: { constructed: "npm entry (no-version) returns null" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  entry: {
                    name: "io.neon/postgres",
                    package: FIND_PACKAGES.npm,
                  },
                },
              }
            : o,
        ),
    },
    {
      name: "toEntry throws on an empty description",
      law: P4_LAW,
      history: { constructed: "npm entry with an empty description" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "find"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  entry: { threw: "Cannot read properties of undefined" },
                },
              }
            : o,
        ),
    },
    {
      name: "hybrid entry keeps the first package instead of the npm one",
      law: P4_LAW,
      history: {
        constructed:
          "remote entry listing an oci package before its npm package",
      },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "find") return o;
          const value = o.value as { entry: Record<string, unknown> };
          return {
            checkpoint: o.checkpoint,
            value: {
              ...value,
              entry: {
                ...value.entry,
                package: FIND_PACKAGES.oci,
              },
            },
          };
        }),
    },
    {
      name: "registry pass checks only the first 50 entries",
      law: P4_LAW,
      history: {
        constructed: "every bundled registry entry, with and without its title",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "registry" && Array.isArray(o.value)
            ? { checkpoint: o.checkpoint, value: o.value.slice(0, 50) }
            : o,
        ),
    },
    {
      name: "bundled entry drops its title when parsed",
      law: P4_LAW,
      history: {
        constructed: "every bundled registry entry, with and without its title",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "registry" && Array.isArray(o.value)
            ? {
                checkpoint: o.checkpoint,
                value: o.value.map((row: { entry: unknown }) =>
                  typeof row.entry === "object" && row.entry !== null
                    ? {
                        ...row,
                        entry: Object.fromEntries(
                          Object.entries(row.entry).filter(
                            ([key]) => key !== "title",
                          ),
                        ),
                      }
                    : row,
                ),
              }
            : o,
        ),
    },
    {
      name: "bundled entries named from their ids despite their titles",
      law: P4_LAW,
      history: {
        constructed: "every bundled registry entry, with and without its title",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "registry" && Array.isArray(o.value)
            ? {
                checkpoint: o.checkpoint,
                value: o.value.map(
                  (row: { titledName: unknown; untitledName: unknown }) => ({
                    ...row,
                    titledName: row.untitledName,
                  }),
                ),
              }
            : o,
        ),
    },
  ],
});

// ---------------------------------------------------------------------------
// P5: schema.ts guards and config.ts persistence
//
// The CLI config lives in `$XDG_CONFIG_HOME/add-mcp/config.json`. Saving the
// selected agents or the find registries and reading them back returns what
// was saved (tests/config.test.ts); registries never saved read back as an
// empty list, which `add-mcp find` takes as unconfigured. A saved registry list that still names the
// old default registry is rewritten on the next read: the URL becomes the
// add-mcp.com one, the old or a missing label becomes "add-mcp registry", a
// custom label stays, and entries the rewrite leaves sharing a URL collapse
// into one, with either entry's label (see limits). The
// rewrite is written back to config.json (tests/config.test.ts, "migrates the
// legacy registry URL and persists it"), so the driver reads the file after
// the last call and the model predicts its whole content, not only what the
// calls return.

const REGISTRY_MODES = [
  "unsaved",
  "empty",
  "custom",
  "legacy-before-new",
  "legacy-label-beside-official",
  "legacy-custom-label",
  "new-before-legacy",
] as const;

type RegistryMode = (typeof REGISTRY_MODES)[number];

interface ConfigSchemaHistory {
  readonly agents: ReadonlyArray<string>;
  readonly registryMode: RegistryMode;
}

const P5_LAW = "P5 schema guards and config round-trip";

const LEGACY_LABEL = "integrations.sh MCP registry";
const NEW_REGISTRY = {
  url: DEFAULT_FIND_REGISTRY_URL,
  label: DEFAULT_FIND_REGISTRY_LABEL,
};
const CUSTOM_REGISTRY = {
  url: "https://registry.example.test/v0/servers",
  label: "custom",
};

// The lists each history saves: none, the ones tests/config.test.ts saves,
// plus a legacy entry followed by an unlabeled new one.
const SAVED_REGISTRIES: Record<
  RegistryMode,
  ReadonlyArray<{ url: string; label?: string }> | undefined
> = {
  unsaved: undefined,
  empty: [],
  custom: [CUSTOM_REGISTRY],
  "legacy-before-new": [
    { url: LEGACY_FIND_REGISTRY_URL },
    { url: DEFAULT_FIND_REGISTRY_URL },
  ],
  "legacy-label-beside-official": [
    { url: LEGACY_FIND_REGISTRY_URL, label: LEGACY_LABEL },
    {
      url: "https://registry.modelcontextprotocol.io/v0.1/servers",
      label: "Official Anthropic registry",
    },
  ],
  "legacy-custom-label": [
    { url: LEGACY_FIND_REGISTRY_URL, label: "My pinned registry" },
  ],
  "new-before-legacy": [
    NEW_REGISTRY,
    { url: LEGACY_FIND_REGISTRY_URL, label: LEGACY_LABEL },
  ],
};

const P5_STATES = {
  unsavedRegistry: "never-saved find registries read back as empty",
  emptyRegistry: "empty find registries round-tripped",
  customRegistry: "custom find registry saved and read back",
  legacyMigrated: "legacy find registry URL migrated and deduplicated",
  legacyLabel: "legacy label replaced beside another registry",
  customLabel: "custom label kept on the migrated URL",
  newBeforeLegacy: "legacy entry after the new URL dropped",
  selectedAgents: "selected agents round-tripped",
} as const;

const P5_MODE_STATES: Record<RegistryMode, string> = {
  unsaved: P5_STATES.unsavedRegistry,
  empty: P5_STATES.emptyRegistry,
  custom: P5_STATES.customRegistry,
  "legacy-before-new": P5_STATES.legacyMigrated,
  "legacy-label-beside-official": P5_STATES.legacyLabel,
  "legacy-custom-label": P5_STATES.customLabel,
  "new-before-legacy": P5_STATES.newBeforeLegacy,
};

// The decision's rule, entry by entry: the legacy URL becomes the new one, a
// missing or legacy label becomes the new label, and any other label stays.
// Entries left sharing a URL collapse into one; which of their labels
// survives is open, so `keep` picks one of the two outcomes.
function readBackRegistries(
  saved: ReadonlyArray<{ url: string; label?: string }>,
  keep: "earlier" | "later",
): Array<{ url: string; label?: string }> {
  const read: Array<{ url: string; label?: string }> = [];
  for (const entry of saved) {
    const next =
      entry.url !== LEGACY_FIND_REGISTRY_URL
        ? entry
        : {
            url: DEFAULT_FIND_REGISTRY_URL,
            label:
              entry.label === undefined || entry.label === LEGACY_LABEL
                ? DEFAULT_FIND_REGISTRY_LABEL
                : entry.label,
          };
    const at = read.findIndex((kept) => kept.url === next.url);
    if (at === -1) read.push(next);
    else if (keep === "later") read[at] = next;
  }
  return read;
}

function withoutSavedRegistries(cfg: unknown): unknown {
  if (typeof cfg !== "object" || cfg === null || !("file" in cfg)) return cfg;
  const { file } = cfg;
  if (typeof file !== "object" || file === null) return cfg;
  return {
    ...cfg,
    file: Object.fromEntries(
      Object.entries(file).filter(([key]) => key !== "findRegistries"),
    ),
  };
}

oracleProperty({
  id: "P5 schema guards and CLI config round-trip and persist migrations",
  owns: [
    "src/schema.ts#isPrototypeMemberName",
    "src/schema.ts#isBearerTokenEnvName",
    "src/config.ts#saveSelectedAgents",
    "src/config.ts#getLastSelectedAgents",
    "src/config.ts#saveFindRegistries",
    "src/config.ts#getFindRegistries",
  ],
  law: {
    statement:
      "isPrototypeMemberName rejects __proto__/constructor/toString and accepts ordinary names; isBearerTokenEnvName enforces POSIX env identifiers; saveSelectedAgents/getLastSelectedAgents and saveFindRegistries/getFindRegistries round-trip accurately, a registry list that was never saved reading back as empty; getFindRegistries rewrites the legacy registry URL to the default one, giving a missing or legacy label the default label and keeping a custom label, collapses the entries this leaves sharing a URL into one, and writes the migrated list back to $XDG_CONFIG_HOME/add-mcp/config.json beside the saved agents.",
    authority:
      "tests/config.test.ts ('readConfig returns empty config for missing file', 'getFindRegistries migrates the legacy registry URL and persists it', 'keeps a custom label on the migrated URL', 'dedupes when old and new URLs both exist', 'respects XDG_CONFIG_HOME') and src/schema.ts; Decision by Andre Landgraf (GitHub andrelandgraf), 2026-07-06: saved configs pointing at the old registry URL are rewritten automatically on the next run, preserving custom labels and deduping (#69).",
    limits:
      "Runs inside the sandboxed HOME, starting each history from a missing config.json and no legacy ~/.agents/.mcp-lock.json. readConfig treats a config.json that does not parse, such as a truncated file, as empty: getLastSelectedAgents returns undefined and the next save overwrites the file; no history starts from an existing file. When the rewrite leaves two entries with different labels sharing a URL (the migrated legacy entry with the default label before the new URL saved without one), the check accepts either label: tests/config.test.ts dedupes only entries whose labels end up equal, and the 2026-07-06 decision says only 'deduping'. For a list that was never saved, the check makes no claim about findRegistries in config.json.",
  },
  histories: {
    arbitrary: fc.record<ConfigSchemaHistory>({
      agents: fc.uniqueArray(
        fc.constantFrom("cursor", "claude-code", "codex", "opencode"),
        { minLength: 1, maxLength: 3 },
      ),
      registryMode: fc.constantFrom(...REGISTRY_MODES),
    }),
    runs: 12,
    fixedSeeds: [20261210],
    states: Object.values(P5_STATES),
    measured: [],
    constructed: REGISTRY_MODES.map((registryMode) => ({
      name: `${registryMode} registries with selected agents`,
      enters: [P5_MODE_STATES[registryMode], P5_STATES.selectedAgents],
      build: (base: ConfigSchemaHistory): ConfigSchemaHistory => ({
        ...base,
        registryMode,
      }),
    })),
  },
  resolve: (h) => h,
  model: (h) => {
    const saved = SAVED_REGISTRIES[h.registryMode];
    const outcomes = (["earlier", "later"] as const).map((keep) => {
      const registries = readBackRegistries(saved ?? [], keep);
      return {
        protoGuardOk: true,
        envGuardOk: true,
        agents: [...h.agents],
        registries,
        file: {
          version: 1,
          lastSelectedAgents: [...h.agents],
          ...(saved === undefined ? {} : { findRegistries: registries }),
        },
      };
    });
    return { outcomes, claimsSavedRegistries: saved !== undefined };
  },
  reached: (h) => [P5_STATES.selectedAgents, P5_MODE_STATES[h.registryMode]],
  driver: async (plan, observe) => {
    const xdgDir = mkdtempSync(join(tmpdir(), "add-mcp-config-oracle-"));
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdgDir;
    try {
      const protoGuardOk =
        isPrototypeMemberName("__proto__") &&
        isPrototypeMemberName("constructor") &&
        isPrototypeMemberName("toString") &&
        !isPrototypeMemberName("neon") &&
        !isPrototypeMemberName("my-server");
      const envGuardOk =
        isBearerTokenEnvName("NEON_API_KEY") &&
        isBearerTokenEnvName("_TOKEN_1") &&
        !isBearerTokenEnvName("123_BAD") &&
        !isBearerTokenEnvName("BAD-NAME") &&
        !isBearerTokenEnvName("");

      await saveSelectedAgents([...plan.agents]);
      const gotAgents = (await getLastSelectedAgents()) ?? [];
      const saved = SAVED_REGISTRIES[plan.registryMode];
      if (saved !== undefined) {
        await saveFindRegistries(saved.map((entry) => ({ ...entry })));
      }
      const regs = await getFindRegistries();
      const file: unknown = JSON.parse(
        readFileSync(join(xdgDir, "add-mcp", "config.json"), "utf-8"),
      );

      observe("cfg", {
        protoGuardOk,
        envGuardOk,
        agents: gotAgents,
        registries: regs,
        file,
      });
    } catch (err) {
      observe("error", err instanceof Error ? err.message : String(err));
    } finally {
      if (prevXdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = prevXdg;
      }
      rmSync(xdgDir, { recursive: true, force: true });
    }
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected) => {
    const error = differs(
      "cfg",
      P5_LAW,
      observed(trace, "error"),
      undefined,
      "config call threw",
    );
    if (error) return error;
    const cfg = observed(trace, "cfg");
    const actual = expected.claimsSavedRegistries
      ? cfg
      : withoutSavedRegistries(cfg);
    const verdicts = expected.outcomes.map((outcome) =>
      differs(
        "cfg",
        P5_LAW,
        actual,
        outcome,
        "schema guard, config round-trip, or persisted config differs",
      ),
    );
    return verdicts.some((verdict) => verdict === undefined)
      ? pass
      : (verdicts[0] ?? pass);
  },
  calibrations: [
    {
      name: "selected agents lost on read",
      law: P5_LAW,
      history: { constructed: "empty registries with selected agents" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cfg"
            ? {
                checkpoint: o.checkpoint,
                value: { ...(o.value as Record<string, unknown>), agents: [] },
              }
            : o,
        ),
    },
    {
      name: "custom registry label dropped on round-trip",
      law: P5_LAW,
      history: { constructed: "custom registries with selected agents" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cfg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  registries: [{ url: CUSTOM_REGISTRY.url }],
                },
              }
            : o,
        ),
    },
    {
      name: "custom label replaced by the default label on migration",
      law: P5_LAW,
      history: {
        constructed: "legacy-custom-label registries with selected agents",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cfg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  registries: [NEW_REGISTRY],
                },
              }
            : o,
        ),
    },
    {
      name: "colliding entries both kept after migration",
      law: P5_LAW,
      history: {
        constructed: "legacy-before-new registries with selected agents",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "cfg"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  registries: [
                    NEW_REGISTRY,
                    { url: DEFAULT_FIND_REGISTRY_URL },
                  ],
                },
              }
            : o,
        ),
    },
    {
      name: "migration returned but config.json keeps the legacy URL",
      law: P5_LAW,
      history: {
        constructed:
          "legacy-label-beside-official registries with selected agents",
      },
      corrupt: (trace) =>
        trace.map((o) => {
          if (o.checkpoint !== "cfg") return o;
          const value = o.value as { file: Record<string, unknown> };
          return {
            checkpoint: o.checkpoint,
            value: {
              ...value,
              file: {
                ...value.file,
                findRegistries:
                  SAVED_REGISTRIES["legacy-label-beside-official"],
              },
            },
          };
        }),
    },
  ],
});

// ---------------------------------------------------------------------------
// P6: splitCommand, tokenize, inferName, and buildServerConfig for paths and quotes

type P6Kind =
  | "path-only"
  | "path-with-flags"
  | "path-with-quoted-arg"
  | "quoted-args"
  | "in-word-quotes"
  | "quoted-path-exe"
  | "padded-path-flags"
  | "unterminated-single"
  | "unterminated-double-path";

interface P6History {
  readonly kind: P6Kind;
}

const P6_STATES = {
  pathOnly: "path with spaces and dashes stays whole",
  pathFlags: "path target splits off trailing flags and keeps spaces in path",
  pathQuotedArg: "path target splits off leading quoted argument",
  quotedArgs: 'single/double quotes and \\" / \\\\ escapes parsed cleanly',
  inWordQuotes: "in-word quotes and unquoted backslashes stay literal",
  quotedPathExe: "quoted path executable infers binary name and splits args",
  unterminatedRejected: "unterminated quote throws with full command",
} as const;

const P6_CASES: Record<
  P6Kind,
  {
    input: string;
    threw: boolean;
    errorFragment?: string;
    command?: string;
    args?: string[];
    inferredName?: string;
  }
> = {
  "path-only": {
    input: "/Applications/App -Beta/bin/server",
    threw: false,
    command: "/Applications/App -Beta/bin/server",
    args: [],
    inferredName: "server",
  },
  "path-with-flags": {
    input: '/Applications/My App/bin/server --port 3000 --name "a b"',
    threw: false,
    command: "/Applications/My App/bin/server",
    args: ["--port", "3000", "--name", "a b"],
    inferredName: "server",
  },
  "path-with-quoted-arg": {
    input: "/opt/My App/server 'a b' --flag",
    threw: false,
    command: "/opt/My App/server",
    args: ["a b", "--flag"],
    inferredName: "server",
  },
  "quoted-args": {
    input: `npx -y @neon/mcp --label 'a "b" c' --msg "say \\"hi\\" \\\\x" ''`,
    threw: false,
    command: "npx",
    args: [
      "-y",
      "@neon/mcp",
      "--label",
      'a "b" c',
      "--msg",
      'say "hi" \\x',
      "",
    ],
    inferredName: "mcp",
  },
  "in-word-quotes": {
    input: `node C:\\mcp\\server.js --config {"a":1} --msg don't --opt="x"`,
    threw: false,
    command: "node",
    args: [
      "C:\\mcp\\server.js",
      "--config",
      '{"a":1}',
      "--msg",
      "don't",
      '--opt="x"',
    ],
    inferredName: "C:\\mcp\\server.js",
  },
  "quoted-path-exe": {
    input: '"/Applications/My App/bin/server" config.json',
    threw: false,
    command: "/Applications/My App/bin/server",
    args: ["config.json"],
    inferredName: "server",
  },
  "padded-path-flags": {
    input: "  /usr/local/bin/my-server --flag  ",
    threw: false,
    command: "/usr/local/bin/my-server",
    args: ["--flag"],
    inferredName: "my-server",
  },
  "unterminated-single": {
    input: "npx -y pkg --name 'O Brien",
    threw: true,
    errorFragment:
      "Unterminated ' quote in command: npx -y pkg --name 'O Brien.",
  },
  "unterminated-double-path": {
    input: '/opt/My App/server --dir "/data',
    threw: true,
    errorFragment:
      'Unterminated " quote in command: /opt/My App/server --dir "/data.',
  },
};

oracleProperty({
  id: "P6 splitCommand, inferName, and buildServerConfig handle quoted args, path targets, and unterminated quotes",
  owns: [
    "src/source-parser.ts#splitCommand",
    "src/source-parser.ts#tokenize",
    "src/source-parser.ts#inferName",
    "src/installer.ts#buildServerConfig",
  ],
  law: {
    statement:
      'splitCommand keeps path executables (including spaces and dashes inside path segments) intact up to the first flag or quoted argument, unquotes leading single/double-quoted tokens with \\" and \\\\ escapes, keeps in-word quotes and unquoted backslashes literal, throws on unterminated quotes naming the full command, and agrees with parseSource.inferredName and buildServerConfig.',
    authority:
      "tests/installer.test.ts, tests/source-parser.test.ts, and src/source-parser.ts (issue #160).",
    limits: "Command targets only.",
  },
  histories: {
    arbitrary: fc.record<P6History>({
      kind: fc.constantFrom(
        "path-only",
        "path-with-flags",
        "path-with-quoted-arg",
        "quoted-args",
        "in-word-quotes",
        "quoted-path-exe",
        "padded-path-flags",
        "unterminated-single",
        "unterminated-double-path",
      ),
    }),
    runs: 27,
    fixedSeeds: [20261210],
    bases: 1,
    states: Object.values(P6_STATES),
    measured: [],
    constructed: [
      {
        name: "path with spaces and dash segment stays whole",
        enters: [P6_STATES.pathOnly],
        build: () => ({ kind: "path-only" }),
      },
      {
        name: "path with spaces splits off trailing flags and quoted arg",
        enters: [P6_STATES.pathFlags],
        build: () => ({ kind: "path-with-flags" }),
      },
      {
        name: "path splits off leading single-quoted arg",
        enters: [P6_STATES.pathQuotedArg],
        build: () => ({ kind: "path-with-quoted-arg" }),
      },
      {
        name: "quoted args with single quotes, escapes, and empty quotes",
        enters: [P6_STATES.quotedArgs],
        build: () => ({ kind: "quoted-args" }),
      },
      {
        name: "in-word quotes and unquoted Windows backslashes stay literal",
        enters: [P6_STATES.inWordQuotes],
        build: () => ({ kind: "in-word-quotes" }),
      },
      {
        name: "quoted path executable infers binary name and splits args",
        enters: [P6_STATES.quotedPathExe],
        build: () => ({ kind: "quoted-path-exe" }),
      },
      {
        name: "whitespace-padded path with flags trims cleanly",
        enters: [P6_STATES.pathFlags],
        build: () => ({ kind: "padded-path-flags" }),
      },
      {
        name: "unterminated single quote throws with command",
        enters: [P6_STATES.unterminatedRejected],
        build: () => ({ kind: "unterminated-single" }),
      },
      {
        name: "unterminated double quote after path throws with full command",
        enters: [P6_STATES.unterminatedRejected],
        build: () => ({ kind: "unterminated-double-path" }),
      },
    ],
  },
  resolve: (h) => h,
  model: (h) => {
    const spec = P6_CASES[h.kind];
    if (spec.threw) {
      return {
        splitThrew: true,
        parseThrew: true,
        errorMatches: true,
        command: null,
        args: null,
        inferredName: null,
        builtCommand: null,
        builtArgs: null,
      };
    }
    return {
      splitThrew: false,
      parseThrew: false,
      errorMatches: true,
      command: spec.command,
      args: spec.args,
      inferredName: spec.inferredName,
      builtCommand: spec.command,
      builtArgs: [...(spec.args ?? []), "--extra"],
    };
  },
  reached: (h) => {
    switch (h.kind) {
      case "path-only":
        return [P6_STATES.pathOnly];
      case "path-with-flags":
      case "padded-path-flags":
        return [P6_STATES.pathFlags];
      case "path-with-quoted-arg":
        return [P6_STATES.pathQuotedArg];
      case "quoted-args":
        return [P6_STATES.quotedArgs];
      case "in-word-quotes":
        return [P6_STATES.inWordQuotes];
      case "quoted-path-exe":
        return [P6_STATES.quotedPathExe];
      case "unterminated-single":
      case "unterminated-double-path":
        return [P6_STATES.unterminatedRejected];
    }
  },
  driver: async (plan, observe) => {
    const spec = P6_CASES[plan.kind];
    let splitThrew = false;
    let splitErr = "";
    let splitRes: { command: string; args: string[] } | undefined;
    try {
      splitRes = splitCommand(spec.input);
    } catch (err) {
      splitThrew = true;
      splitErr = err instanceof Error ? err.message : String(err);
    }

    let parseThrew = false;
    let parseErr = "";
    let parsed: ReturnType<typeof parseSource> | undefined;
    let built: ReturnType<typeof buildServerConfig> | undefined;
    try {
      parsed = parseSource(spec.input);
      built = buildServerConfig(parsed, { args: ["--extra"] });
    } catch (err) {
      parseThrew = true;
      parseErr = err instanceof Error ? err.message : String(err);
    }

    const errorMatches = spec.threw
      ? splitErr.includes(spec.errorFragment ?? "") &&
        parseErr.includes(spec.errorFragment ?? "")
      : !splitThrew && !parseThrew;

    observe("p6", {
      splitThrew,
      parseThrew,
      errorMatches,
      command: splitRes?.command ?? null,
      args: splitRes?.args ?? null,
      inferredName: parsed?.inferredName ?? null,
      builtCommand: built?.command ?? null,
      builtArgs: built?.args ?? null,
    });
  },
  timeout: TIMEOUT,
  check: (_plan, trace, expected): Verdict => {
    const actual = trace.find((o) => o.checkpoint === "p6")?.value;
    return (
      differs(
        "splitCommand and buildServerConfig",
        "P6 command target splitting and quote handling",
        actual,
        expected,
        "Command splitting, inferredName, or buildServerConfig disagreed with model",
      ) ?? pass
    );
  },
  calibrations: [
    {
      name: "path target with flags keeps flags inside command",
      law: "P6 command target splitting and quote handling",
      history: {
        constructed:
          "path with spaces splits off trailing flags and quoted arg",
      },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "p6"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  command:
                    '/Applications/My App/bin/server --port 3000 --name "a b"',
                  args: [],
                },
              }
            : o,
        ),
    },
    {
      name: "unterminated quote accepted silently",
      law: "P6 command target splitting and quote handling",
      history: { constructed: "unterminated single quote throws with command" },
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "p6"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  splitThrew: false,
                  parseThrew: false,
                  errorMatches: false,
                },
              }
            : o,
        ),
    },
  ],
});
