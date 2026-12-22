import { importSigningKey } from "@docx-corpus/shared/download-keys";
import { routeLocalNeon } from "@docx-corpus/shared/neon";
import { neon, neonConfig } from "@neondatabase/serverless";
import { handleRequest } from "./handler";
import type { TeamDeps } from "./team";

routeLocalNeon(neonConfig);

interface Env {
  DATABASE_URL: string;
  CORS_ORIGIN: string;
  URL_SIGNING_SECRET?: string;
  TEAM_DATABASE_URL?: string;
}

let signing: { secret: string; key: Promise<CryptoKey> } | undefined;

function signingKeyFor(secret: string | undefined): Promise<CryptoKey> | undefined {
  if (!secret) return undefined;
  if (signing?.secret !== secret) signing = { secret, key: importSigningKey(secret) };
  return signing.key;
}

function teamFor({ TEAM_DATABASE_URL: url }: Env): TeamDeps | undefined {
  if (!url) return undefined;
  return { query: (text, params) => neon(url).query(text, params) };
}

export default {
  fetch(request, env, ctx) {
    return handleRequest(request, {
      query: (text, params) => neon(env.DATABASE_URL).query(text, params),
      corsOrigin: env.CORS_ORIGIN,
      cache: { store: caches.default, waitUntil: (promise) => ctx.waitUntil(promise) },
      signingKey: signingKeyFor(env.URL_SIGNING_SECRET),
      team: teamFor(env),
    });
  },
} satisfies ExportedHandler<Env>;
