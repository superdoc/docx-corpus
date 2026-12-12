import { createClerkClient } from "@clerk/backend";
import { bearerToken } from "@docx-corpus/shared/download-keys";
import type { ClerkUser } from "./keys-api";

export const AUTHORIZED_PARTIES = ["https://docxcorp.us", "https://www.docxcorp.us"];
/** `astro dev`'s address, which `bun run dev:site` serves /keys from. */
export const LOCAL_SITE = "http://localhost:4321";

/** The site origins whose session tokens count. A development instance (pk_test_) also takes the local site. */
export function authorizedParties(publishableKey: string): string[] {
  return publishableKey.startsWith("pk_test_")
    ? [...AUTHORIZED_PARTIES, LOCAL_SITE]
    : AUTHORIZED_PARTIES;
}

export interface ClerkOptions {
  secretKey: string;
  publishableKey: string;
  jwtKey?: string;
}

/**
 * Verifies the Clerk session token that docxcorp.us/keys sends as a Bearer token. Cookies
 * are dropped, so a signed-out request is a 401, never a handshake redirect.
 */
export function createClerkAuth(options: ClerkOptions) {
  const clerk = createClerkClient({ ...options, telemetry: { disabled: true } });
  const parties = authorizedParties(options.publishableKey);
  return {
    async authenticate(request: Request): Promise<string | null> {
      const token = bearerToken(request.headers.get("Authorization"));
      if (!token) return null;
      const state = await clerk.authenticateRequest(
        new Request(request.url, { headers: { Authorization: `Bearer ${token}` } }),
        { authorizedParties: parties, acceptsToken: "session_token" },
      );
      return state.isAuthenticated ? state.toAuth().userId : null;
    },

    async lookupUser(userId: string): Promise<ClerkUser> {
      const user = await clerk.users.getUser(userId);
      const email =
        user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId)
          ?.emailAddress ?? null;
      return { email };
    },
  };
}
