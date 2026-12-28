import js from "@eslint/js"
import tseslint from "typescript-eslint"

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "coverage/", "test-results/", "playwright-report/", "examples/*/hintdot.min.js",
    "examples/*/node_modules/", "examples/*/dist/"] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ["scripts/**/*.mjs", "test/e2e/**/*.mjs"],
    languageOptions: { globals: { URL: "readonly", process: "readonly", console: "readonly", window: "readonly", Buffer: "readonly" } },
  },
  {
    /* The game code the stack fixtures are captured from: its errors are on purpose. */
    files: ["test/core/stacks/game.js"],
    languageOptions: { sourceType: "script", globals: { document: "readonly", window: "readonly" } },
    rules: { "no-undef": "off", "@typescript-eslint/no-extraneous-class": "off" },
  },
  {
    files: ["examples/shared/**/*.js"],
    languageOptions: {
      globals: {
        document: "readonly", location: "readonly", URLSearchParams: "readonly",
        setInterval: "readonly", clearInterval: "readonly", setTimeout: "readonly", clearTimeout: "readonly",
        innerWidth: "readonly", innerHeight: "readonly", window: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
)
