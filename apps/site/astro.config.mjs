import { defineConfig } from 'astro/config';

export default defineConfig({
  site: 'https://docxcorp.us',
  output: 'static',
  trailingSlash: 'never',
  build: {
    format: 'file',
  },
  vite: {
    server: {
      // In production docxcorp.us/keys/api/* routes to the files Worker. In `astro dev`,
      // /keys sends it to the local one from `bun run dev:files`.
      proxy: {
        '/keys/api': 'http://localhost:8788',
      },
    },
  },
});
