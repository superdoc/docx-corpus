import { createClerkClient } from "@clerk/backend";
import { bearerToken } from "@docx-corpus/shared/download-keys";
import type { ClerkUser } from "./keys-api";

export const AUTHORIZED_PARTIES = ["https://docxcorp.us", "https://www.docxcorp.us"];
export const LOCAL_SITE = "http://localhost:4321";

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
