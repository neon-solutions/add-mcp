// Lints the oracle files and the production source they own with the
// @tanstack/oracles rules only. The rest of the repo is formatted with
// Prettier and has no ESLint setup of its own.
import oracles from "@tanstack/eslint-plugin-oracles";
import tsParser from "@typescript-eslint/parser";

export default [
  { ignores: ["dist/**", "node_modules/**", "registry/**", "web/**"] },
  { files: ["**/*.ts"], languageOptions: { parser: tsParser } },
  oracles.configs.recommended,
  oracles.configs.production,
];
