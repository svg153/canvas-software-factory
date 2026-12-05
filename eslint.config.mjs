import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: [
      "**/node_modules/**",
      "**/dist/**",
      "artifacts/**",
      ".software-factory/**",
      ".impeccable/**",
    ],
  },
  js.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: { ...globals.node },
    },
  },
  {
    // Canvas UI runs in the Copilot App webview (browser globals).
    files: ["com.github.copilot/extensions/software-factory/*.mjs"],
    languageOptions: {
      globals: { ...globals.browser },
    },
  },
];
