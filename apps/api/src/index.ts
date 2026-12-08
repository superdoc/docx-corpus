import { neon } from "@neondatabase/serverless";
import { handleRequest } from "./handler";

interface Env {
  DATABASE_URL: string;
  CORS_ORIGIN: string;
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, {
      query: (text, params) => neon(env.DATABASE_URL).query(text, params),
      corsOrigin: env.CORS_ORIGIN,
      cache: { store: caches.default, waitUntil: (promise) => ctx.waitUntil(promise) },
    });
  },
} satisfies ExportedHandler<Env>;
