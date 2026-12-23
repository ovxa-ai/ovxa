import js from "@eslint/js";
import globals from "globals";
import hooks from "eslint-plugin-react-hooks";
import nextPlugin from "@next/eslint-plugin-next";
import ts from "typescript-eslint";

export default ts.config(
  {
    ignores: [
      "**/node_modules",
      "**/.next",
      "target",
      "packages/api-client/src/schema.ts",
      "**/next-env.d.ts",
      "playwright-report",
      "test-results",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.{ts,tsx}"],
    extends: [...ts.configs.strictTypeChecked],
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    rules: {
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
      "@typescript-eslint/no-confusing-void-expression": "off",
      // Used where the data model guarantees a value that the types cannot show.
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { varsIgnorePattern: "^_", argsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ["apps/dashboard/**/*.{ts,tsx}"],
    plugins: { "@next/next": nextPlugin },
    extends: [hooks.configs.flat.recommended],
    rules: { ...nextPlugin.configs.recommended.rules, ...nextPlugin.configs["core-web-vitals"].rules },
    settings: { next: { rootDir: "apps/dashboard" } },
  },
  { files: ["scripts/**/*.mjs", "*.js"], languageOptions: { globals: globals.node } },
);
