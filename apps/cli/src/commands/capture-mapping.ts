import type { CaptureOutcome } from "@docx-corpus/scraper";
import { INTERRUPTED_PREFIX } from "@docx-corpus/shared";
import {
  FAILURE_REASONS,
  type FailureReason,
  failureReasonOf,
  isFailureReason,
  isRefusedAgain,
  QUARANTINE_MESSAGES,
} from "@docx-corpus/shared/failure-reasons";

export interface LegacyRow {
  id: string;
  status: string;
  error_message: string | null;
  is_valid_docx: boolean | null;
}

export interface PlannedCapture {
  legacy_id: string;
  outcome: CaptureOutcome;
  failure_reason: FailureReason | null;
  error_detail: string | null;
  document_id: string | null;
  sha256: string | null;
}

export type NamedDocument = "stored" | "no file" | "missing";

export interface LegacyMapping {
  rowClass: string;
  capture: PlannedCapture | null;
  failure: { code: FailureReason; recorded: FailureReason } | null;
  quarantineReason: FailureReason | null;
  canonicalId: string | null;
  named: { id: string; state: NamedDocument } | null;
}

export const CROSS_CRAWL = "cross-crawl duplicate";
export const STORED_ID = /^[0-9a-f]{64}$/;
const DUPLICATE_OF = /^duplicate content of (.+)$/s;
const SYNTHETIC_PREFIXES = [INTERRUPTED_PREFIX, "failed-", "dup-", "removed-"];

const QUARANTINE_CODES = new Map(
  Object.entries(QUARANTINE_MESSAGES).flatMap(([code, message]): [string, FailureReason][] =>
    isFailureReason(code) ? [[message, code]] : [],
  ),
);

export const QUARANTINE_LIST = [...QUARANTINE_CODES.keys()];

export function namedDocumentOf(message: string | null): string | null {
  if (message === null) return null;
  return DUPLICATE_OF.exec(message)?.[1] ?? null;
}

function failureOf(row: LegacyRow): { code: FailureReason; recorded: FailureReason } {
  const message = row.error_message ?? "";
  const code = failureReasonOf(message, row.is_valid_docx);
  const settledInItsCrawl = row.is_valid_docx === null && isRefusedAgain(message);
  const retryable = row.is_valid_docx !== false && !settledInItsCrawl;
  if (FAILURE_REASONS[code].retryable === retryable) return { code, recorded: code };
  return {
    code,
    recorded: retryable ? "legacy_unclassified_valid" : "legacy_unclassified_invalid",
  };
}

export function mapLegacyRow(
  row: LegacyRow,
  namedState: (id: string) => NamedDocument,
): LegacyMapping {
  const message = row.error_message;
  const namedId = namedDocumentOf(message);
  const named =
    namedId === null
      ? null
      : { id: namedId, state: namedId === row.id ? "missing" : namedState(namedId) };
  const linked = named?.state === "stored" ? named.id : null;
  const empty = { failure: null, quarantineReason: null, canonicalId: null, named };
  const capture = (
    outcome: CaptureOutcome,
    fields: Partial<PlannedCapture> = {},
  ): PlannedCapture => ({
    legacy_id: row.id,
    outcome,
    failure_reason: null,
    error_detail: null,
    document_id: null,
    sha256: null,
    ...fields,
  });
  const failed = (rowClass: string, outcome: "failed" | "interrupted", sha256: string | null) => {
    const failure = failureOf(row);
    return {
      ...empty,
      rowClass,
      failure,
      capture: capture(outcome, {
        failure_reason: failure.recorded,
        error_detail: message,
        sha256,
      }),
    };
  };
  const unexpected = { ...empty, rowClass: `unexpected: ${row.status} row`, capture: null };

  if (STORED_ID.test(row.id)) {
    const own = { document_id: row.id, sha256: row.id };
    switch (row.status) {
      case "uploaded":
        return { ...empty, rowClass: "sha256 uploaded", capture: capture("stored", own) };
      case "removed":
        return { ...empty, rowClass: "sha256 removed", capture: capture("removed", own) };
      case "quarantined":
        return { ...empty, rowClass: "sha256 quarantined", capture: capture("stored", own) };
      case "retired":
        return { ...empty, rowClass: "sha256 retired", capture: capture("stored", own) };
      case "failed": {
        const quarantined = message === null ? undefined : QUARANTINE_CODES.get(message);
        if (quarantined === undefined) return failed("sha256 failed, no file", "failed", row.id);
        return {
          ...empty,
          rowClass: "sha256 failed, file quarantined",
          quarantineReason: quarantined,
          capture: capture("stored", own),
        };
      }
      case "duplicate":
        if (message === CROSS_CRAWL) {
          return {
            ...empty,
            rowClass: "sha256 duplicate, cross-crawl",
            capture: capture("skipped"),
          };
        }
        return {
          ...empty,
          rowClass: linked
            ? "sha256 duplicate, retired copy"
            : "sha256 duplicate, retired copy of no stored document",
          canonicalId: linked,
          capture: capture("stored", own),
        };
      default:
        return unexpected;
    }
  }

  const prefix = SYNTHETIC_PREFIXES.find((p) => row.id.startsWith(p));
  if (prefix === undefined) return unexpected;
  const target = linked === null ? { error_detail: message } : { document_id: linked };
  switch (row.status) {
    case "removed":
      return { ...empty, rowClass: `${prefix} removed`, capture: capture("removed", target) };
    case "duplicate":
      if (message === CROSS_CRAWL) {
        return { ...empty, rowClass: `${prefix} cross-crawl`, capture: capture("skipped") };
      }
      return {
        ...empty,
        rowClass: linked ? `${prefix} duplicate` : `${prefix} duplicate of no stored document`,
        capture: capture("duplicate", target),
      };
    case "failed":
      return failed(
        `${prefix} failed`,
        prefix === INTERRUPTED_PREFIX ? "interrupted" : "failed",
        null,
      );
    default:
      return unexpected;
  }
}
