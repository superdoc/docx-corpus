import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: { "*": "vp check --fix" },
  fmt: { ignorePatterns: ["**/*.md", "**/*.toml", "ml/**"] },
  lint: {
    jsPlugins: ["./scripts/no-comments.ts"],
    ignorePatterns: ["db/migrations/**"],
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
    rules: {
      "comments/no-comments": "error",
      "no-console": "error",
      "typescript/consistent-type-assertions": ["error", { assertionStyle: "never" }],
      "typescript/no-explicit-any": "error",
      "typescript/no-non-null-assertion": "error",
      "typescript/no-unsafe-argument": "error",
      "typescript/no-unsafe-assignment": "error",
      "typescript/no-unsafe-call": "error",
      "typescript/no-unsafe-member-access": "error",
      "typescript/no-unsafe-return": "error",
      "typescript/switch-exhaustiveness-check": "error",
    },
    overrides: [
      {
        files: [
          "packages/shared/src/ui.ts",
          "packages/shared/src/worker-log.ts",
          "apps/*/src/lambda-log.ts",
        ],
        rules: { "no-console": "off" },
      },
      {
        files: ["**/*.test.ts", "**/__tests__/**"],
        rules: { "typescript/await-thenable": "off", "typescript/unbound-method": "off" },
      },
    ],
  },
});
