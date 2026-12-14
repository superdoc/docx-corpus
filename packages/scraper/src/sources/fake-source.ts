import { documentKey } from "@docx-corpus/shared/storage/keys";
import { inspectDocx } from "../validation";
import {
  type Candidate,
  type CaptureFailure,
  defineSource,
  type FetchOutcome,
  type ReadySource,
  type SourceAdapter,
  type SourceId,
  SourceHalt,
} from "./types";

export type FakeItem = {
  itemKey: string;
  url?: string;
  license?: string | null;
} & ({ bytes: Uint8Array } | { fails: CaptureFailure; interrupted?: boolean } | { halts: string });

export interface FakeLocator {
  readonly v: 1;
  readonly index: number;
  readonly [field: string]: number;
}

export interface FakeSourceOptions {
  id?: SourceId;
  collections: Readonly<Record<string, readonly FakeItem[]>>;
  pageSize?: number;
  concurrency?: number;
  urlSkip?: SourceAdapter<FakeLocator>["urlSkip"];
  enumeratorVersion?: number;
  publishable?: (candidate: Candidate<FakeLocator>) => boolean;
}

export interface FakeSource {
  entry: ReadySource;
  adapter: SourceAdapter<FakeLocator>;
  fetched: string[];
}

function isFakeLocator(value: unknown): value is FakeLocator {
  return (
    typeof value === "object" &&
    value !== null &&
    "v" in value &&
    value.v === 1 &&
    "index" in value &&
    typeof value.index === "number" &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0
  );
}

function itemAt(items: readonly FakeItem[], index: number): FakeItem {
  const item = items[index];
  if (!item) throw new Error(`no fake item ${index}`);
  return item;
}

export function fakeSource({
  id = "pmc",
  collections,
  pageSize = 2,
  concurrency = 2,
  urlSkip = "collection",
  enumeratorVersion = 1,
  publishable = (candidate) => candidate.license?.id != null,
}: FakeSourceOptions): FakeSource {
  const fetched: string[] = [];
  const itemsOf = (collection: string): readonly FakeItem[] => collections[collection] ?? [];

  const candidate = (collection: string, index: number): Candidate<FakeLocator> => {
    const item = itemAt(itemsOf(collection), index);
    return {
      collection,
      itemKey: item.itemKey,
      locator: { v: 1, index },
      sourceUrl: item.url ?? `https://fake.example/${collection}/${item.itemKey}.docx`,
      license: item.license === undefined ? undefined : { id: item.license },
    };
  };

  const adapter: SourceAdapter<FakeLocator> = {
    id,
    name: "Fake source",
    enumeratorVersion,
    urlSkip,
    publishable,
    parseLocator: (value) => (isFakeLocator(value) ? value : null),
    collections: async () => Object.keys(collections),
    async *enumerate(collection, cursor) {
      const items = itemsOf(collection);
      const start = cursor === null ? 0 : Number(cursor);
      if (!Number.isSafeInteger(start) || start < 0) throw new Error(`bad cursor ${cursor}`);
      for (let at = start; at < items.length; at += pageSize) {
        const end = Math.min(at + pageSize, items.length);
        const candidates = Array.from({ length: end - at }, (_, i) =>
          candidate(collection, at + i),
        );
        yield { candidates, cursor: end < items.length ? String(end) : null };
      }
    },
    open(ctx) {
      return {
        concurrency,
        async fetch(wanted): Promise<FetchOutcome> {
          const item = itemAt(itemsOf(wanted.collection), wanted.locator.index);
          fetched.push(`${wanted.collection}/${wanted.itemKey}`);
          if ("halts" in item) throw new SourceHalt(item.halts);
          if ("fails" in item) {
            const detail = `fake failure: ${item.fails}`;
            return item.interrupted
              ? { kind: "interrupted", reason: item.fails, detail }
              : { kind: "failed", reason: item.fails, detail };
          }
          const check = await inspectDocx(item.bytes);
          if (!check.valid) {
            return {
              kind: "invalid",
              reason: check.code,
              detail: check.error,
              sizeBytes: check.sizeBytes,
            };
          }
          const { bytes } = item;
          return {
            kind: "docx",
            sha256: check.sha256,
            sizeBytes: check.sizeBytes,
            save: () => ctx.storage.writeIfNotExists(documentKey(check.sha256), bytes),
            discard: async () => {},
          };
        },
      };
    },
  };
  return { entry: defineSource(adapter), adapter, fetched };
}
