import { createMemoryStorage } from "@docx-corpus/shared";
import { expect, test } from "bun:test";
import {
  FAILURE_REASONS,
  type FailureReason,
  failureReasonOf,
  INVALID_DOCX,
  isRefusedAgain,
  QUARANTINE_MESSAGES,
} from "@docx-corpus/shared/failure-reasons";
import { toFetchedRecord } from "./commoncrawl/cc-fetch";
import { type CcFetchResult, MalformedCcFetchResult } from "./commoncrawl/cc-fetch-protocol";
import type { CdxRecord } from "./commoncrawl/cdx-filter-protocol";
import { CommonCrawlRefusing, HttpError } from "./commoncrawl/warc";
import type { Config } from "./config";
import { docxOutcome, fetchDocxObject } from "./fetchers/object";
import { createRateLimiter } from "./rate-limiter";
import { type ProcessContext, processRecord } from "./scraper";
import { type FetchedRecord, SourceError, type WarcSource } from "./source";
import { contextFor, createSourceContext } from "./sources/context";
import { candidateOf } from "./sources/dataverse/catalog";
import { fakeDataverse, fixtureHits } from "./sources/dataverse/fake-dataverse";
import { dataverseAdapter, HARVARD } from "./sources/dataverse/index";
import type { DownloadLimits, FetchOutcome } from "./sources/types";
import { buildZip, CONTENT_TYPES, docxBytes } from "./test-zip";

type Outcome = Parameters<ProcessContext["db"]["recordOutcome"]>[0];

const RECORD: CdxRecord = {
  url: "https://a.example/x.docx",
  mime: "",
  status: "200",
  digest: "",
  length: 1,
  offset: 0,
  filename: "f",
};

const config: Config = {
  crawl: { id: "", concurrency: 1, rateLimitRps: 1, maxRps: 1, minRps: 1, timeoutMs: 1000 },
  storage: { localPath: "/nonexistent" },
  database: { url: "postgres://unused" },
  r2: null,
};

const staging = { promote: async () => true, drop: async () => {} };
const lambda = (result: CcFetchResult) => async () => toFetchedRecord(result, staging);
const throws = (err: unknown) => async (): Promise<FetchedRecord> => {
  throw err;
};
const invalid = (error: string) => async (): Promise<FetchedRecord> => ({
  kind: "invalid",
  sizeBytes: 1,
  error,
});
const docx = (save: () => Promise<boolean>) => async (): Promise<FetchedRecord> => ({
  kind: "docx",
  sha256: "0".repeat(64),
  sizeBytes: 1,
  save,
  discard: async () => {},
});
const lambdaFailed = (error: string): CcFetchResult => ({
  url: RECORD.url,
  status: "fetch_failed",
  error,
});

async function failureOf(
  fetch: WarcSource["fetch"],
  recordingFails = false,
  before?: string,
): Promise<Outcome> {
  const written: Outcome[] = [];
  const db: ProcessContext["db"] = {
    recordOutcome: async (doc) => {
      if (recordingFails && doc.status === "uploaded") throw new Error("connection lost");
      written.push(doc);
    },
    getDocument: async () => null,
    findRemoved: async () => null,
  };
  await processRecord(RECORD, {
    db,
    source: { concurrency: 1, fetch },
    config,
    crawlId: "C1",
    stats: { saved: 0, skipped: 0, failed: 0, retryable: 0 },
    rateLimiter: createRateLimiter({ initialRps: 1000, minRps: 1, maxRps: 1000 }),
    processedHashes: new Set(),
    refusedBefore: new Map(before === undefined ? [] : [[RECORD.url, [before]]]),
  }).catch(() => {});
  const failed = written.find((doc) => doc.status === "failed");
  if (!failed) throw new Error("processRecord recorded no failure");
  return failed;
}

const S3 = "S3 GetObject failed after";

const SCRAPER_PATHS: [FailureReason, WarcSource["fetch"], boolean?][] = [
  ["warc_forbidden", throws(new HttpError(403, "WARC fetch HTTP 403 after 21 attempts"))],
  ["warc_throttled", throws(new HttpError(503, "WARC fetch HTTP 503 after 21 attempts"))],
  ["warc_throttled", throws(new SourceError(new CommonCrawlRefusing(503, 1_800_000).message))],
  ["warc_http_error", throws(new HttpError(500, "WARC fetch failed: 500 Internal Server Error"))],
  ["warc_not_found", throws(new HttpError(404, "WARC fetch failed: 404 Not Found"))],
  ["warc_not_found", lambda(lambdaFailed(`${S3} 1 attempts: NoSuchKey: no such key`))],
  ["warc_network", throws(new Error("WARC fetch timed out after 45000 ms"))],
  ["warc_throttled", lambda(lambdaFailed(`${S3} 20 attempts: SlowDown: Please slow down.`))],
  ["deadline_exceeded", lambda(lambdaFailed("The invocation ran out of time before this record"))],
  ["warc_unparseable", throws(new Error("Invalid WARC record: no HTTP header separator found"))],
  ["warc_unparseable", lambda(lambdaFailed("Invalid WARC byte range: offset 0, length 0"))],
  ...Object.values(INVALID_DOCX).map((error): [FailureReason, WarcSource["fetch"]] => [
    failureReasonOf(error, false),
    invalid(error),
  ]),
  [
    "invalid_warc_truncated",
    invalid("File is truncated: Common Crawl cut the record short (WARC-Truncated: length)"),
  ],
  [
    "stage_upload_failed",
    lambda({
      url: RECORD.url,
      status: "storage_failed",
      error: "R2 upload failed: socket hang up",
    }),
  ],
  [
    "source_unavailable",
    throws(
      new SourceError("The scrape stopped before this record's cc-fetch invocation", {
        deferred: true,
      }),
    ),
  ],
  ["source_protocol_error", throws(new MalformedCcFetchResult({}, "not an object"))],
  [
    "store_failed",
    docx(async () => {
      throw new Error("socket hang up");
    }),
  ],
  ["record_failed", docx(async () => true), true],
];

const LEGACY: [FailureReason, string, boolean | null][] = [
  ...Object.values(QUARANTINE_MESSAGES).map((message): [FailureReason, string, boolean] => [
    failureReasonOf(message, true),
    message,
    true,
  ]),
  ["legacy_not_uploaded", "backfill: valid docx but not uploaded to R2", true],
  ["legacy_unclassified_valid", "an error no code matches", null],
  ["legacy_unclassified_invalid", "an error no code matches", false],
];

test.each(SCRAPER_PATHS)(
  "the scraper records %s with the is_valid_docx its retryable keeps",
  async (code, fetch, recordingFails) => {
    const { error_message, is_valid_docx = null } = await failureOf(fetch, recordingFails);
    expect(error_message).toBeString();
    expect(failureReasonOf(error_message ?? "", is_valid_docx)).toBe(code);
    expect(FAILURE_REASONS[code].retryable).toBe(is_valid_docx !== false);
  },
);

test.each(LEGACY)(
  "%s, which no current path writes, keeps the retryable of its old rows",
  (code, message, isValidDocx) => {
    expect(failureReasonOf(message, isValidDocx)).toBe(code);
    expect(FAILURE_REASONS[code].retryable).toBe(isValidDocx !== false);
  },
);

const runnerContext = (limits: Partial<DownloadLimits>, body = new Uint8Array()) =>
  createSourceContext({
    http: async () => new Response(body),
    env: {},
    storage: createMemoryStorage(),
    limits,
  });

const INFLATING = buildZip([
  { name: "[Content_Types].xml", data: CONTENT_TYPES },
  { name: "word/document.xml", data: "x".repeat(100_000) },
]);

const RUNNER_PATHS: [FailureReason, () => Promise<FetchOutcome>][] = [
  [
    "invalid_too_large",
    () =>
      fetchDocxObject(RECORD.url, {}, runnerContext({ maxDownloadBytes: 10 }, new Uint8Array(50))),
  ],
  [
    "invalid_inflate_limit",
    () => docxOutcome(INFLATING, runnerContext({ maxInflatedBytes: 50_000 }), {}),
  ],
  [
    "checksum_mismatch",
    () => docxOutcome(docxBytes(), runnerContext({}), { expected: { sizeBytes: 1 } }),
  ],
];

test.each(RUNNER_PATHS)(
  "the source runner's fetchers report %s, retryable unless the file is invalid",
  async (code, fetch) => {
    const outcome = await fetch();
    expect(outcome.kind === "docx" ? null : outcome.reason).toBe(code);
    expect(FAILURE_REASONS[code].retryable).toBe(outcome.kind !== "invalid");
  },
);

async function dataverseGuestbookFetch(): Promise<FetchOutcome> {
  const entry = (await fixtureHits()).find((e) => e.hit["file_id"] === "2968911");
  const candidate = entry && candidateOf(entry.hit, entry.license, HARVARD);
  if (!candidate) throw new Error("no fixture candidate for 2968911");
  const adapter = dataverseAdapter({ fetch: { sleep: async () => {} } });
  const fake = fakeDataverse({ hits: [], guestbook: [candidate.itemKey] });
  const ctx = contextFor(adapter, {
    http: fake.http,
    env: {},
    storage: createMemoryStorage(),
    pacer: { now: () => 0, sleep: async () => {} },
  });
  return adapter.open(ctx).fetch(candidate, new AbortController().signal);
}

const REFUSALS: [FailureReason, () => Promise<FetchOutcome>][] = [
  ["access_guestbook_required", dataverseGuestbookFetch],
];

test.each(REFUSALS)(
  "a source reports %s for a refusal no retry can pass, so it is not retryable",
  async (code, fetch) => {
    const outcome = await fetch();
    expect(outcome.kind === "docx" ? null : outcome.reason).toBe(code);
    expect(outcome.kind).toBe("failed");
    expect(FAILURE_REASONS[code].retryable).toBe(false);
  },
);

const REFUSED_AGAIN_PATHS: [FailureReason, WarcSource["fetch"], string][] = [
  [
    "warc_forbidden_again",
    lambda(lambdaFailed(`${S3} 1 attempts: AccessDenied: Access Denied`)),
    "WARC fetch HTTP 403",
  ],
  [
    "warc_not_found_again",
    lambda(lambdaFailed(`${S3} 1 attempts: NoSuchKey: no such key`)),
    "WARC fetch failed: 404 Not Found",
  ],
];

test.each(REFUSED_AGAIN_PATHS)(
  "the scraper records %s, not retried, when cc-fetch fails the way the record failed before",
  async (code, fetch, before) => {
    const { error_message, is_valid_docx = null } = await failureOf(fetch, false, before);
    expect(failureReasonOf(error_message ?? "", is_valid_docx)).toBe(code);
    expect(is_valid_docx).toBeNull();
    expect(FAILURE_REASONS[code].retryable).toBe(false);
  },
);

test.each([
  { reported: "a reason", coded: { reason: "warc_http_error", httpStatus: 400 } },
  { reported: "only an HTTP status", coded: { httpStatus: 400 } },
] as const)(
  "the scraper leaves an Unknown cc-fetch failure retryable after a 403 when cc-fetch reports $reported that is not a 403",
  async ({ coded }) => {
    const error = `${S3} 1 attempts: Unknown: UnknownError`;
    const fetch = lambda({ ...lambdaFailed(error), ...coded });
    const { error_message } = await failureOf(fetch, false, "WARC fetch HTTP 403");
    expect(error_message).toBe(`WARC fetch via Lambda failed: ${error}`);
    expect(isRefusedAgain(error_message ?? "")).toBe(false);
  },
);

test("every code is tied to the path that writes it or to its old rows", () => {
  const tied = new Set(
    [...SCRAPER_PATHS, ...LEGACY, ...RUNNER_PATHS, ...REFUSALS, ...REFUSED_AGAIN_PATHS].map(
      ([code]) => code,
    ),
  );
  expect<string[]>([...tied].sort()).toEqual(Object.keys(FAILURE_REASONS).sort());
});
