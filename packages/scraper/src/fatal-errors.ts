import { ConfigError } from "@docx-corpus/shared";

const AUTH_ERROR_NAMES = new Set([
  "AccessDenied",
  "AccessDeniedException",
  "CredentialsProviderError",
  "ExpiredToken",
  "ExpiredTokenException",
  "Forbidden",
  "InvalidAccessKeyId",
  "InvalidClientTokenId",
  "InvalidSignatureException",
  "ResourceNotFoundException",
  "SignatureDoesNotMatch",
  "UnrecognizedClientException",
]);

const AUTH_MESSAGE =
  /is not authorized to perform|security token included in the request is (invalid|expired)|could not load credentials|function not found/i;

function nameAndMessage(err: unknown): { name?: string; message: string; status?: number } {
  if (typeof err === "string") return { message: err };
  if (typeof err !== "object" || err === null) return { message: String(err) };
  const name = "name" in err && typeof err.name === "string" ? err.name : undefined;
  const message =
    "message" in err && typeof err.message === "string" ? err.message : JSON.stringify(err);
  const metadata = "$metadata" in err ? err.$metadata : undefined;
  const status =
    typeof metadata === "object" &&
    metadata !== null &&
    "httpStatusCode" in metadata &&
    typeof metadata.httpStatusCode === "number"
      ? metadata.httpStatusCode
      : undefined;
  return { name, message, status };
}

export function isAuthError(err: unknown): boolean {
  const { name, message, status } = nameAndMessage(err);
  if (status === 403) return true;
  if (name !== undefined && AUTH_ERROR_NAMES.has(name)) return true;
  const leadingName = message.match(/^(?:R2 upload failed: )?(\w+):/)?.[1];
  if (leadingName !== undefined && AUTH_ERROR_NAMES.has(leadingName)) return true;
  return AUTH_MESSAGE.test(message);
}

export function lambdaErrorMessage(payload: string): string {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "errorMessage" in parsed &&
      typeof parsed.errorMessage === "string" &&
      parsed.errorMessage
    ) {
      return parsed.errorMessage;
    }
  } catch {}
  return payload || "no error message";
}

export function lambdaAuthError(err: unknown, functionName: string) {
  const { message } = nameAndMessage(err);
  return new ConfigError(
    `AWS refused to run the ${functionName} Lambda: ${message}. ` +
      `Check that AWS_PROFILE or the AWS credentials in use can invoke ${functionName} ` +
      "in the --region you passed, and that the function exists there. " +
      "The records it was sent were not marked failed.",
    { cause: err },
  );
}

export function lambdaConfigError(message: string, functionName: string) {
  return new ConfigError(
    `The ${functionName} Lambda is misconfigured: ${message}. Set R2_ACCOUNT_ID, ` +
      "R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME in its environment " +
      "variables. The records it was sent were not marked failed.",
  );
}

function r2RefusalDetail(err: unknown): string {
  const { message, status } = nameAndMessage(err);
  return status !== undefined && message === "UnknownError" ? `HTTP ${status}` : message;
}

export function r2ListingAuthError(err: unknown, prefix: string) {
  return new ConfigError(
    `R2 refused to list ${prefix}: ${r2RefusalDetail(err)}. Check R2_ACCESS_KEY_ID and ` +
      "R2_SECRET_ACCESS_KEY, and that the key can read the bucket.",
    { cause: err },
  );
}

export function r2AuthError(err: unknown, where: string) {
  const detail = r2RefusalDetail(err);
  return new ConfigError(
    `R2 refused ${where}: ${detail}. Check the R2 keys it uses. ` +
      "The scrape stopped before publishing, and the record was not marked failed.",
    { cause: err },
  );
}
