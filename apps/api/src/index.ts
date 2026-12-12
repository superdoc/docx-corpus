import { importSigningKey } from "@docx-corpus/shared/download-keys";
import { routeLocalNeon } from "@docx-corpus/shared/neon";
import { neon, neonConfig } from "@neondatabase/serverless";
import { handleRequest } from "./handler";

routeLocalNeon(neonConfig);

interface Env {
  DATABASE_URL: string;
  CORS_ORIGIN: string;
  URL_SIGNING_SECRET?: string;
}

let signing: { secret: string; key: Promise<CryptoKey> } | undefined;

function signingKeyFor(secret: string | undefined): Promise<CryptoKey> | undefined {
  if (!secret) return undefined;
  if (signing?.secret !== secret) signing = { secret, key: importSigningKey(secret) };
  return signing.key;
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, {
      query: (text, params) => neon(env.DATABASE_URL).query(text, params),
      corsOrigin: env.CORS_ORIGIN,
      cache: { store: caches.default, waitUntil: (promise) => ctx.waitUntil(promise) },
      signingKey: signingKeyFor(env.URL_SIGNING_SECRET),
    });
  },
} satisfies ExportedHandler<Env>;
