import type {
  AccountDetails,
  CreatedKeyResponse,
  ErrorResponse,
  KeyDetails,
  AccountResponse as KeysAccountResponse,
} from "@docx-corpus/shared/api-contract";
import { isRecord } from "@docx-corpus/shared/is-record";

export type Account = Omit<AccountDetails, "created_at" | "terms_accepted"> &
  Partial<Pick<AccountDetails, "terms_accepted">>;

export interface AccountResponse extends Pick<KeysAccountResponse, "keys" | "max_active_keys"> {
  account: Account | null;
}

export type CreatedKey = Pick<CreatedKeyResponse, "key" | "prefix">;

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isAccount(value: unknown): value is Account {
  return (
    isRecord(value) &&
    typeof value.email === "string" &&
    isStringOrNull(value.name) &&
    isStringOrNull(value.company) &&
    typeof value.building === "string" &&
    isStringOrNull(value.building_note) &&
    typeof value.contact_opt_in === "boolean" &&
    (value.terms_accepted === undefined || typeof value.terms_accepted === "boolean")
  );
}

function isKeyDetails(value: unknown): value is KeyDetails {
  return (
    isRecord(value) &&
    typeof value.prefix === "string" &&
    typeof value.created_at === "string" &&
    isStringOrNull(value.last_used_on) &&
    isStringOrNull(value.revoked_at)
  );
}

export function isAccountResponse(value: unknown): value is AccountResponse {
  return (
    isRecord(value) &&
    (value.account === null || isAccount(value.account)) &&
    Array.isArray(value.keys) &&
    value.keys.every(isKeyDetails) &&
    typeof value.max_active_keys === "number"
  );
}

export function isCreatedKey(value: unknown): value is CreatedKey {
  return isRecord(value) && typeof value.key === "string" && typeof value.prefix === "string";
}

export function isErrorResponse(value: unknown): value is Pick<ErrorResponse, "error"> {
  return isRecord(value) && typeof value.error === "string";
}
