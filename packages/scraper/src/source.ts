import type { Storage } from "@docx-corpus/shared";
import type { FailureReason } from "@docx-corpus/shared/failure-reasons";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import { CommonCrawlRefusing, type FetchOptions, fetchWarcRecord } from "./commoncrawl/warc";
import type { WarcResult } from "./warc/record";
import { documentKey } from "@docx-corpus/shared/storage/keys";
import { COMMON_CRAWL, type DocxRepair, inspectDocx, MAX_INFLATED_BYTES } from "./validation";

export type FetchWarcRecord = (record: CdxRecord, options: FetchOptions) => Promise<WarcResult>;

export type SourceFetchOptions = Pick<FetchOptions, "timeoutMs" | "rateLimiter" | "onError"> & {
  crawlId: string;
};

export type FetchedRecord =
  | { kind: "invalid"; sizeBytes: number; error: string; contentDisposition?: string }
  | {
      kind: "docx";
      sha256: string;
      sizeBytes: number;
      repair?: DocxRepair;
      contentDisposition?: string;
      save(key?: string): Promise<boolean>;
      discard(): Promise<void>;
    };

export class SourceError extends Error {
  readonly deferred: boolean;

  constructor(message: string, options?: ErrorOptions & { deferred?: boolean }) {
    super(message, options);
    this.deferred = options?.deferred ?? false;
  }
}

export class StoreInterrupted extends Error {}

export class FetchFailed extends Error {
  constructor(
    message: string,
    readonly reason: FailureReason | undefined,
  ) {
    super(message);
  }
}

export interface WarcSource {
  concurrency: number;
  preflight?(): Promise<void>;
  stop?(): void;
  fetch(record: CdxRecord, options: SourceFetchOptions): Promise<FetchedRecord>;
}

export function httpsSource(
  storage: Pick<Storage, "writeIfNotExists">,
  concurrency: number,
  fetchRecord: FetchWarcRecord = fetchWarcRecord,
  maxInflatedBytes = MAX_INFLATED_BYTES,
): WarcSource {
  return {
    concurrency,
    async fetch(record, options) {
      const result = await fetchRecord(record, options).catch((err: unknown) => {
        if (err instanceof CommonCrawlRefusing) throw new SourceError(err.message, { cause: err });
        throw err;
      });
      const { contentDisposition } = result;
      const check = await inspectDocx(result.content, {
        warcTruncated: result.truncated,
        archive: COMMON_CRAWL,
        maxInflatedBytes,
      });
      if (!check.valid) {
        return {
          kind: "invalid",
          sizeBytes: check.sizeBytes,
          error: check.error,
          contentDisposition,
        };
      }
      return {
        kind: "docx",
        sha256: check.sha256,
        sizeBytes: check.sizeBytes,
        ...(check.repair === undefined ? {} : { repair: check.repair }),
        contentDisposition,
        save: (key = documentKey(check.sha256)) => storage.writeIfNotExists(key, check.content),
        discard: async () => {},
      };
    },
  };
}
