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
          "apps/cc-fetch/index.ts",
          "apps/cc-fetch/lambda-log.ts",
          "apps/cdx-filter/*.ts",
          "packages/scraper/admission.ts",
          "packages/scraper/commoncrawl/cc-fetch-protocol.ts",
          "packages/scraper/commoncrawl/cdx-filter-protocol.ts",
          "packages/scraper/commoncrawl/warc-record.ts",
          "packages/scraper/core.ts",
          "packages/scraper/retry.ts",
          "packages/scraper/validation.ts",
          "packages/shared/storage/keys.ts",
        ],
        rules: {
          "no-restricted-globals": [
            "error",
            { name: "Bun", message: "This file runs in a Node Lambda, where Bun does not exist." },
          ],
        },
      },
      {
        files: ["packages/shared/ui.ts", "packages/shared/worker-log.ts", "apps/*/lambda-log.ts"],
        rules: { "no-console": "off" },
      },
      {
        files: ["**/*.test.ts", "**/__tests__/**"],
        rules: { "typescript/await-thenable": "off", "typescript/unbound-method": "off" },
      },
    ],
  },
});
