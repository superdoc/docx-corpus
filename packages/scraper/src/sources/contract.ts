import { expect, test } from "bun:test";
import { isFailureReason } from "@docx-corpus/shared/failure-reasons";
import {
  type Candidate,
  CODES_AWAITING_MIGRATION,
  type FetchOutcome,
  isSourceId,
  type Locator,
  type ReadySource,
  type SourceAdapter,
  type SourceContext,
} from "./types";

export interface ContractFixture {
  context: SourceContext;
  collection?: string;
  maxPages?: number;
  fetchSample?: number;
}

const SHA256 = /^[0-9a-f]{64}$/;
const GARBAGE_LOCATORS: unknown[] = [null, undefined, "x", 1, [], {}, { v: "1" }];

async function pagesOf<L extends Locator>(
  adapter: SourceAdapter<L>,
  collection: string,
  cursor: string | null,
  ctx: SourceContext,
  maxPages: number,
): Promise<{ candidates: Candidate<L>[]; cursor: string | null }[]> {
  const pages: { candidates: Candidate<L>[]; cursor: string | null }[] = [];
  for await (const page of adapter.enumerate(collection, cursor, ctx)) {
    pages.push({ candidates: [...page.candidates], cursor: page.cursor });
    if (pages.length >= maxPages) break;
  }
  return pages;
}

function pacingProblems(pacing: SourceAdapter<Locator>["pacing"]): string[] {
  return Object.entries(pacing ?? {}).flatMap(([host, rate]) => {
    const problems: string[] = [];
    const parsed = URL.parse(`https://${host}`);
    if (parsed === null || parsed.host !== host.toLowerCase()) {
      problems.push(`pacing names "${host}", which is not a host`);
    }
    const rates = [rate.rps, rate.minRps ?? rate.rps, rate.maxRps ?? rate.rps];
    if (!rates.every((rps) => Number.isFinite(rps) && rps > 0)) {
      problems.push(`pacing for ${host} needs positive requests per second`);
    }
    return problems;
  });
}

const keysOf = <L extends Locator>(pages: { candidates: Candidate<L>[] }[]) =>
  pages.flatMap((page) => page.candidates.map((c) => c.itemKey));

function outcomeProblems(itemKey: string, outcome: FetchOutcome): string[] {
  const known = (reason: string) =>
    isFailureReason(reason) || CODES_AWAITING_MIGRATION.some((code) => code === reason);
  switch (outcome.kind) {
    case "docx":
      return SHA256.test(outcome.sha256) && outcome.sizeBytes > 0
        ? []
        : [`${itemKey}: a docx outcome needs a lowercase SHA-256 and a size`];
    case "invalid":
    case "failed":
    case "interrupted":
      return known(outcome.reason)
        ? []
        : [`${itemKey}: ${outcome.reason} is not a failure_reasons code`];
  }
}

async function adapterProblems<L extends Locator>(
  adapter: SourceAdapter<L>,
  { context: ctx, collection: named, maxPages = 3, fetchSample = 3 }: ContractFixture,
): Promise<string[]> {
  const problems: string[] = [];
  const id: string = adapter.id;
  if (!isSourceId(id)) problems.push(`${id} is not a registered source id`);
  if (!Number.isSafeInteger(adapter.enumeratorVersion) || adapter.enumeratorVersion < 1) {
    problems.push("enumeratorVersion must be a positive integer");
  }
  for (const garbage of GARBAGE_LOCATORS) {
    if (adapter.parseLocator(garbage) !== null) {
      problems.push(`parseLocator accepted ${JSON.stringify(garbage) ?? "undefined"}`);
    }
  }
  problems.push(...pacingProblems(adapter.pacing));

  const collection = named ?? (await adapter.collections(ctx))[0];
  if (collection === undefined) return [...problems, "collections() listed no collection"];
  if (!/^\S{1,200}$/.test(collection))
    problems.push(`collection "${collection}" is not 1-200 non-space characters`);
  const prepared = (await adapter.prepare?.(collection, ctx)) ?? { ready: true };
  if (!prepared.ready) return [...problems, `${collection} is not ready: ${prepared.reason}`];

  const pages = await pagesOf(adapter, collection, null, ctx, maxPages);
  const keys = keysOf(pages);
  if (keys.length === 0) problems.push(`${collection} enumerated no candidates`);
  const pageOf = new Map(pages.flatMap((page, at) => page.candidates.map((c) => [c, at] as const)));
  const seen = new Set<string>();
  for (const candidate of pages.flatMap((page) => page.candidates)) {
    const { itemKey, locator } = candidate;
    if (itemKey === "") problems.push("a candidate has an empty itemKey");
    const pageKey = `${pageOf.get(candidate) ?? -1} ${itemKey}`;
    if (seen.has(pageKey))
      problems.push(`${itemKey} is enumerated twice in one page of ${collection}`);
    seen.add(pageKey);
    if (candidate.collection !== collection) {
      problems.push(`${itemKey} says collection ${candidate.collection}, not ${collection}`);
    }
    if (!Number.isSafeInteger(locator.v) || locator.v < 1) {
      problems.push(`${itemKey}: locator.v must be a positive integer`);
    }
    const stored: unknown = JSON.parse(JSON.stringify(locator));
    if (!Bun.deepEquals(adapter.parseLocator(stored), locator)) {
      problems.push(`${itemKey}: parseLocator does not read back the locator saved as JSON`);
    }
  }

  if (!Bun.deepEquals(keysOf(await pagesOf(adapter, collection, null, ctx, maxPages)), keys)) {
    problems.push(`enumerating ${collection} twice gave different item keys`);
  }
  for (const [at, page] of pages.slice(0, -1).entries()) {
    const after = pages.slice(at + 1);
    if (page.cursor === null) {
      problems.push(`page ${at + 1} of ${collection} has no cursor, but more pages follow it`);
      continue;
    }
    const resumed = await pagesOf(adapter, collection, page.cursor, ctx, after.length);
    if (!Bun.deepEquals(keysOf(resumed), keysOf(after))) {
      problems.push(
        `resuming ${collection} from page ${at + 1}'s cursor did not give the pages after it`,
      );
    }
  }

  const fetcher = adapter.open(ctx);
  if (!Number.isSafeInteger(fetcher.concurrency) || fetcher.concurrency < 1) {
    problems.push("the fetcher's concurrency must be a positive integer");
  }
  try {
    for (const candidate of pages.flatMap((page) => page.candidates).slice(0, fetchSample)) {
      const outcome = await fetcher.fetch(candidate, ctx.signal);
      problems.push(...outcomeProblems(candidate.itemKey, outcome));
      if (outcome.kind === "docx") await outcome.discard();
    }
  } finally {
    fetcher.stop?.();
  }
  return problems;
}

export function checkSourceContract(
  entry: ReadySource,
  fixture: ContractFixture,
): Promise<string[]> {
  return entry.use((adapter) => adapterProblems(adapter, fixture));
}

export function describeSourceContract(
  entry: ReadySource,
  fixture: () => ContractFixture | Promise<ContractFixture>,
): void {
  test(`${entry.id} meets the source contract`, async () => {
    expect(await checkSourceContract(entry, await fixture())).toEqual([]);
  });
}
