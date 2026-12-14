import { failureReasonOf, reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import type { Candidate, FetchOutcome, Locator, SourceContext } from "../sources/types";
import { SourceHalt } from "../sources/types";
import { GENERIC_ARCHIVE, type ArchiveProfile } from "../validation";
import {
  type FetchOptions,
  fetchWarcRange,
  HttpError,
  type WarcLocation,
  WarcRefusing,
} from "../warc/range";
import { docxOutcome } from "./object";

export interface WarcDocxOptions extends Omit<FetchOptions, "fetch" | "userAgent"> {
  archive?: ArchiveProfile;
}

export async function fetchDocxFromWarc(
  location: WarcLocation,
  candidate: Pick<Candidate<Locator>, "expected">,
  ctx: SourceContext,
  { archive = GENERIC_ARCHIVE, ...options }: WarcDocxOptions = {},
): Promise<FetchOutcome> {
  let result;
  try {
    result = await fetchWarcRange(location, {
      timeoutMs: ctx.limits.timeoutMs,
      ...options,
      fetch: ctx.http,
      userAgent: ctx.userAgent,
    });
  } catch (err) {
    if (err instanceof WarcRefusing) throw new SourceHalt(err.message, { cause: err });
    if (ctx.signal.aborted) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof HttpError) {
      return { kind: "failed", reason: reasonForHttpStatus(err.status), detail };
    }
    const reason = failureReasonOf(detail, false);
    return {
      kind: "failed",
      reason:
        reason === "warc_unparseable" || reason === "deadline_exceeded" ? reason : "warc_network",
      detail,
    };
  }
  return docxOutcome(result.content, ctx, {
    archive,
    ...(candidate.expected === undefined ? {} : { expected: candidate.expected }),
    ...(result.contentDisposition === undefined
      ? {}
      : { contentDisposition: result.contentDisposition }),
    ...(result.truncated === undefined ? {} : { warcTruncated: result.truncated }),
  });
}
