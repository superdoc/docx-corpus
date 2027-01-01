import type { TextWriter } from "@docx-corpus/shared";
import { isRecord } from "@docx-corpus/shared/is-record";
import type { CaptureStore, Removal } from "../capture-store";
import { csvRows, DumpError } from "./dump";
import { deletionsName, type ZenodoIndex } from "./shards";

export interface Deletion {
  recid: string;
  parent_id: string | null;
  reason: string | null;
  date: string | null;
}

export type Deletions = ReadonlyMap<string, Deletion>;

const ID = /^\d+$/;
const COLUMNS = ["record_id", "parent_id", "removal_reason", "removal_date"] as const;
const REASON = /^[a-z0-9-]{1,40}$/;
const DATE = /^\d{4}-\d{2}-\d{2}/;

const cell = (value: string | undefined, valid: RegExp): string | null =>
  value !== undefined && valid.test(value) ? value : null;

export async function* deletionsIn(source: AsyncIterable<Uint8Array>): AsyncGenerator<Deletion> {
  let columns: number[] | null = null;
  for await (const row of csvRows(source)) {
    if (columns === null) {
      columns = COLUMNS.map((name) => row.indexOf(name));
      if (columns[0] === -1) throw new DumpError("the deletions file has no record_id column");
      continue;
    }
    const [recidAt = -1, parentAt = -1, reasonAt = -1, dateAt = -1] = columns;
    const recid = cell(row[recidAt], ID);
    if (recid === null) continue;
    yield {
      recid,
      parent_id: cell(row[parentAt], ID),
      reason: cell(row[reasonAt], REASON),
      date: cell(row[dateAt], DATE)?.slice(0, 10) ?? null,
    };
  }
}

export class RecordIds {
  private readonly numbers = new Set<number>();
  private readonly others = new Set<string>();

  private static numberOf(recid: string): number | null {
    const n = Number(recid);
    return Number.isSafeInteger(n) && String(n) === recid ? n : null;
  }

  get size(): number {
    return this.numbers.size + this.others.size;
  }

  has(recid: string): boolean {
    const n = RecordIds.numberOf(recid);
    return n === null ? this.others.has(recid) : this.numbers.has(n);
  }

  add(recid: string): void {
    const n = RecordIds.numberOf(recid);
    if (n === null) this.others.add(recid);
    else this.numbers.add(n);
  }
}

export const formatDeletion = (deletion: Deletion): string => `${JSON.stringify(deletion)}\n`;

export async function writeDeletions(
  open: () => AsyncIterable<Uint8Array>,
  writer: () => TextWriter,
): Promise<RecordIds> {
  const pass = async (later: Map<string, Deletion> | null) => {
    const ids = new RecordIds();
    const repeated = new Map<string, Deletion>();
    const out = writer();
    try {
      for await (const deletion of deletionsIn(open())) {
        if (ids.has(deletion.recid)) {
          repeated.set(deletion.recid, deletion);
          continue;
        }
        ids.add(deletion.recid);
        await out.write(formatDeletion(later?.get(deletion.recid) ?? deletion));
      }
    } catch (err) {
      await out.abort().catch(() => {});
      throw err;
    }
    return { ids, repeated, out };
  };
  const commit = async (out: TextWriter) => {
    try {
      await out.end();
    } catch (err) {
      await out.abort().catch(() => {});
      throw err;
    }
  };
  const first = await pass(null);
  if (first.repeated.size === 0) {
    await commit(first.out);
    return first.ids;
  }
  await first.out.abort();
  const second = await pass(first.repeated);
  await commit(second.out);
  return second.ids;
}

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function parseDeletion(line: string): Deletion | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const { recid, parent_id, reason, date } = value;
  if (typeof recid !== "string" || !ID.test(recid)) return null;
  if (!textOrNull(parent_id) || !textOrNull(reason) || !textOrNull(date)) return null;
  return { recid, parent_id, reason, date };
}

export async function loadDeletions(index: ZenodoIndex, version: string): Promise<Deletions> {
  const text = (await index.read(deletionsName(version))) ?? "";
  const deletions = new Map<string, Deletion>();
  for (const line of text.split("\n")) {
    const deletion = line === "" ? null : parseDeletion(line);
    if (deletion) deletions.set(deletion.recid, deletion);
  }
  return deletions;
}

export function removalOf(deletion: Deletion): Removal {
  const why = deletion.reason ?? "no reason given";
  const when = deletion.date === null ? "" : ` on ${deletion.date}`;
  return { match: "item", reason: `deleted from Zenodo (${why})${when}` };
}

export function withDeletions(store: CaptureStore, deletions: Deletions): CaptureStore {
  return {
    collectionState: (source, collection) => store.collectionState(source, collection),
    saveCursor: (source, collection, version, cursor) =>
      store.saveCursor(source, collection, version, cursor),
    completeCollection: (source, collection, version) =>
      store.completeCollection(source, collection, version),
    priorCaptures: (source, collection, itemKeys) =>
      store.priorCaptures(source, collection, itemKeys),
    removedContent: (sha256) => store.removedContent(sha256),
    findDocument: (sha256) => store.findDocument(sha256),
    insertDocument: (document) => store.insertDocument(document),
    recordCaptures: (writes) => store.recordCaptures(writes),
    startListing: (source, collection) => store.startListing(source, collection),
    interruptedCount: (source, collection) => store.interruptedCount(source, collection),
    unlistedCount: (source, collection) => store.unlistedCount(source, collection),
    async removedItems(source, probes) {
      const found = await store.removedItems(source, probes);
      if (source !== "zenodo") return found;
      for (const { itemKey } of probes) {
        const deletion = deletions.get(itemKey.split(":")[0] ?? "");
        if (deletion && !found.has(itemKey)) found.set(itemKey, removalOf(deletion));
      }
      return found;
    },
  };
}
