import { defineConfig } from "vite-plus";

export default defineConfig({
  staged: { "*": "vp check --fix" },
  fmt: { ignorePatterns: ["**/*.md", "**/*.toml", "ml/**", "db/migrations/**"] },
  lint: { options: { typeAware: true, typeCheck: true } },
});
