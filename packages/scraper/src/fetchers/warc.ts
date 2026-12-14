import { failureReasonOf, reasonForHttpStatus } from "@docx-corpus/shared/failure-reasons";
import type { HostLimiter } from "../pacing";
import { createRateLimiter, type RateLimiter } from "../rate-limiter";
import { sleep as realSleep } from "../retry";
import type { Candidate, FetchOutcome, Locator, SourceContext } from "../sources/types";
import { SourceHalt } from "../sources/types";
import { GENERIC_ARCHIVE, type ArchiveProfile } from "../validation";
import {
  type FetchOptions,
  fetchWarcRange,
  HttpError,
  type WarcLocation,
  WarcRefusing,
  WarcTooLarge,
} from "../warc/range";
import { docxOutcome } from "./object";

export interface WarcDocxOptions extends Omit<FetchOptions, "fetch" | "userAgent" | "signal"> {
  archive?: ArchiveProfile;
}

function paced(host: HostLimiter, limiter: RateLimiter): RateLimiter {
  return {
    ...limiter,
    acquire: async (budgetMs) => {
      await host.acquire();
      await limiter.acquire(budgetMs);
    },
    reportSuccess: () => {
      host.reportSuccess();
      limiter.reportSuccess();
    },
    reportError: (status) => {
      host.reportError(status);
      limiter.reportError(status);
    },
  };
}

export async function fetchDocxFromWarc(
  location: WarcLocation,
  candidate: Pick<Candidate<Locator>, "expected">,
  ctx: SourceContext,
  { archive = GENERIC_ARCHIVE, ...options }: WarcDocxOptions = {},
): Promise<FetchOutcome> {
  const { maxDownloadBytes, maxInflatedBytes, timeoutMs } = ctx.limits;
  const sleep = options.sleep ?? realSleep;
  const limiter =
    options.rateLimiter ??
    createRateLimiter({ initialRps: 1000, minRps: 1000, maxRps: 1000, firstPauseMs: 0, sleep });
  let result;
  try {
    result = await fetchWarcRange(location, {
      timeoutMs,
      maxBytes: maxDownloadBytes,
      maxInflatedBytes,
      ...options,
      verifyRange: true,
      rateLimiter: paced(ctx.pacer.limiter(location.url), limiter),
      fetch: ctx.http,
      userAgent: ctx.userAgent,
      signal: ctx.signal,
    });
  } catch (err) {
    if (err instanceof WarcRefusing) throw new SourceHalt(err.message, { cause: err });
    if (ctx.signal.aborted) throw err;
    const detail = err instanceof Error ? err.message : String(err);
    if (err instanceof WarcTooLarge) {
      return { kind: "invalid", reason: "invalid_too_large", detail, sizeBytes: err.sizeBytes };
    }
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
  if (result.content.length > maxDownloadBytes) {
    return {
      kind: "invalid",
      reason: "invalid_too_large",
      detail: `the archived file is ${result.content.length} bytes, over the ${maxDownloadBytes} byte limit`,
      sizeBytes: result.content.length,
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
