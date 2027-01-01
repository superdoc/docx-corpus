import type { R2Config, Storage } from "@docx-corpus/shared";
import type { FailureReason } from "@docx-corpus/shared/failure-reasons";
import type { HostPacer, HostRate } from "../pacing";
import type { DocxRepair } from "../validation";

export const SOURCE_IDS = [
  "commoncrawl",
  "eot",
  "pmc",
  "cellar",
  "zenodo",
  "archive-org",
  "dataverse",
  "figshare",
] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

export const isSourceId = (value: string): value is SourceId =>
  SOURCE_IDS.some((id) => id === value);

export type CaptureFailure = FailureReason;

export type ChecksumAlgorithm = "md5" | "sha1" | "sha256";

export interface Checksum {
  algorithm: ChecksumAlgorithm;
  hex: string;
}

export interface License {
  id: string | null;
  url?: string;
  attribution?: string;
}

export type Json =
  | string
  | number
  | boolean
  | null
  | readonly Json[]
  | { readonly [key: string]: Json };

export interface Locator {
  readonly v: number;
  readonly [field: string]: Json;
}

export interface Candidate<L extends Locator> {
  collection: string;
  itemKey: string;
  locator: L;
  sourceUrl?: string;
  provenanceUrl?: string;
  filename?: string;
  expected?: { sizeBytes?: number; checksum?: Checksum };
  license?: License;
  capturedAt?: string;
}

export interface Page<L extends Locator> {
  candidates: readonly Candidate<L>[];
  cursor: string | null;
}

export interface Digests {
  md5: string;
  sha1: string;
}

export type FetchOutcome =
  | {
      kind: "docx";
      sha256: string;
      sizeBytes: number;
      repair?: DocxRepair;
      digests?: Digests;
      contentDisposition?: string;
      save(key: string): Promise<boolean>;
      discard(): Promise<void>;
    }
  | {
      kind: "invalid";
      reason: CaptureFailure;
      detail: string;
      sizeBytes: number;
      contentDisposition?: string;
    }
  | { kind: "failed"; reason: CaptureFailure; detail: string; retryAfterMs?: number }
  | { kind: "interrupted"; reason: CaptureFailure; detail: string };

export class SourceHalt extends Error {}

export interface DownloadLimits {
  maxDownloadBytes: number;
  maxInflatedBytes: number;
  timeoutMs: number;
}

export const DEFAULT_LIMITS: DownloadLimits = {
  maxDownloadBytes: 100 * 1024 * 1024,
  maxInflatedBytes: 512 * 1024 * 1024,
  timeoutMs: 120_000,
};

export const USER_AGENT = "docx-corpus (https://github.com/superdoc/docx-corpus)";

export type Http = (url: string, init: RequestInit) => Promise<Response>;

export type SourceStorage = Pick<Storage, "writeIfNotExists" | "exists" | "copy" | "delete">;

export interface SourceContext {
  r2: R2Config | null;
  http: Http;
  storage: SourceStorage;
  env: Readonly<Record<string, string | undefined>>;
  userAgent: string;
  limits: DownloadLimits;
  pacer: HostPacer;
  signal: AbortSignal;
}

export interface Fetcher<L extends Locator> {
  readonly concurrency: number;
  preflight?(): Promise<void>;
  fetch(candidate: Candidate<L>, signal: AbortSignal): Promise<FetchOutcome>;
  stop?(): void;
}

export type Preparation = { ready: true } | { ready: false; reason: string };

export interface UpstreamDeletions<L extends Locator> {
  reasonFor(itemKey: string, listed?: L): string | undefined;
}

export type UrlSkip = "collection" | "source";

export interface SourceAdapter<L extends Locator> {
  readonly id: SourceId;
  readonly name: string;
  readonly enumeratorVersion: number;
  readonly urlSkip: UrlSkip;
  readonly limits?: Partial<DownloadLimits>;
  readonly pacing?: Readonly<Record<string, HostRate>>;
  publishable(candidate: Candidate<L>): boolean;
  parseLocator(value: unknown): L | null;
  collections(ctx: SourceContext): Promise<readonly string[]>;
  prepare?(collection: string, ctx: SourceContext): Promise<Preparation>;
  deletions?(ctx: SourceContext): Promise<UpstreamDeletions<L> | null>;
  enumerate(collection: string, cursor: string | null, ctx: SourceContext): AsyncIterable<Page<L>>;
  open(ctx: SourceContext): Fetcher<L>;
}

export type Visit<R> = <L extends Locator>(adapter: SourceAdapter<L>) => R;

export interface ReadySource {
  readonly status: "ready";
  readonly id: SourceId;
  readonly name: string;
  use<R>(visit: Visit<R>): R;
}

export interface PlannedSource {
  readonly status: "planned";
  readonly id: SourceId;
  readonly name: string;
  readonly homepage: string;
}

export type RegisteredSource = ReadySource | PlannedSource;

export function defineSource<L extends Locator>(adapter: SourceAdapter<L>): ReadySource {
  return { status: "ready", id: adapter.id, name: adapter.name, use: (visit) => visit(adapter) };
}

export function plannedSource(id: SourceId, name: string, homepage: string): PlannedSource {
  return { status: "planned", id, name, homepage };
}
