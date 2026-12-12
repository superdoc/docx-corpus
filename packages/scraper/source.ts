import type { Storage } from "@docx-corpus/shared";
import type { CdxRecord } from "./commoncrawl/cdx-r2";
import { type FetchOptions, fetchWarcRecord } from "./commoncrawl/warc";
import type { WarcResult } from "./commoncrawl/warc-record";
import { documentKey } from "./core";
import { inspectDocx } from "./validation";

export type FetchWarcRecord = (record: CdxRecord, options: FetchOptions) => Promise<WarcResult>;

export type SourceFetchOptions = Pick<FetchOptions, "timeoutMs" | "rateLimiter" | "onError"> & {
  crawlId: string;
};

/** A fetched CDX record: a valid docx, or a body that is not one. */
export type FetchedRecord =
  | { kind: "invalid"; sizeBytes: number; error: string; contentDisposition?: string }
  | {
      kind: "docx";
      sha256: string;
      sizeBytes: number;
      contentDisposition?: string;
      /** Stores the document at `documentKey(sha256)`; resolves true if this call stored it. */
      save(): Promise<boolean>;
      /** Undoes any store the fetch itself made, for a document the scraper will not keep. */
      discard(): Promise<void>;
    };

/** A source infrastructure failure that must fail the run after the URL is recorded. */
export class SourceError extends Error {}

/** Where the scraper gets WARC records from. `fetch` throws when a record cannot be fetched. */
export interface WarcSource {
  /** How many records the scraper keeps in flight. */
  concurrency: number;
  fetch(record: CdxRecord, options: SourceFetchOptions): Promise<FetchedRecord>;
}

/** Fetches each record from data.commoncrawl.org and stores valid documents only on `save`. */
export function httpsSource(
  storage: Pick<Storage, "writeIfNotExists">,
  concurrency: number,
  fetchRecord: FetchWarcRecord = fetchWarcRecord,
): WarcSource {
  return {
    concurrency,
    async fetch(record, options) {
      await options.rateLimiter?.acquire();
      const result = await fetchRecord(record, options);
      const { contentDisposition } = result;
      const check = await inspectDocx(result.content);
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
        contentDisposition,
        save: () => storage.writeIfNotExists(documentKey(check.sha256), result.content),
        discard: async () => {},
      };
    },
  };
}
