import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

export default tseslint.config(
  // .claude/worktrees holds other sessions' checkouts of this repo, each with its own tsconfig.
  { ignores: ["dist/**", ".vercel/**", "node_modules/**", ".claude/**", "public/recorder.mjs", "public/arrange.mjs", "public/arrange-contract.mjs", "public/arrange-blueprint.mjs"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.browser, ...globals.node } },
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
);
