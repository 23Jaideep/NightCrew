import js from "@eslint/js";
import sonarjs from "eslint-plugin-sonarjs";
import globals from "globals";

export default [
  { ignores: ["node_modules/", "coverage/", "state/", "state-*/", "runs/", "scratch/"] },
  js.configs.recommended,
  sonarjs.configs.recommended,
  {
    files: ["**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.node }
  },
  {
    files: ["test/**/*.mjs"],
    rules: {
      // Tests create throwaway directories under the OS temp folder on purpose.
      "sonarjs/publicly-writable-directories": "off"
    }
  }
];
