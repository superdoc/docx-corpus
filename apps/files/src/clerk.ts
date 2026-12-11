import { createClerkClient } from "@clerk/backend";
import { bearerToken } from "@docx-corpus/shared/download-keys";
import type { ClerkUser } from "./keys-api";

export const AUTHORIZED_PARTIES = ["https://docxcorp.us", "https://www.docxcorp.us"];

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
  return {
    async authenticate(request: Request): Promise<string | null> {
      const token = bearerToken(request.headers.get("Authorization"));
      if (!token) return null;
      const state = await clerk.authenticateRequest(
        new Request(request.url, { headers: { Authorization: `Bearer ${token}` } }),
        { authorizedParties: AUTHORIZED_PARTIES, acceptsToken: "session_token" },
      );
      return state.isAuthenticated ? state.toAuth().userId : null;
    },

    async lookupUser(userId: string): Promise<ClerkUser> {
      const user = await clerk.users.getUser(userId);
      const email =
        user.emailAddresses.find((address) => address.id === user.primaryEmailAddressId)
          ?.emailAddress ?? null;
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || null;
      return { email, name };
    },
  };
}
