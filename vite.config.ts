import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: { "*": "vp check --fix" },
  fmt: { ignorePatterns: ["**/*.md", "**/*.toml", "ml/**"] },
  lint: {
    options: { typeAware: true, typeCheck: true, denyWarnings: true },
    overrides: [
      {
        files: ["**/*.test.ts", "**/__tests__/**"],
        rules: { "typescript/await-thenable": "off", "typescript/unbound-method": "off" },
      },
    ],
  },
});
