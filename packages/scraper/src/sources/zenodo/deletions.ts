import type { TextWriter } from "@docx-corpus/shared";
import { isRecord } from "@docx-corpus/shared/is-record";
import { csvRows, DumpError } from "./dump";
import { deletionsName, type Manifest, type ZenodoIndex } from "./shards";

export interface Deletion {
  recid: string;
  parent_id: string | null;
  reason: string | null;
  date: string | null;
}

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

export interface DeletionReasons {
  readonly records: number;
  reasonFor(recid: string): string | undefined;
}

export function deletionReasons(text: string): DeletionReasons {
  const phrases = new Map<string, string>();
  const reasons = new Map<string, string>();
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const deletion = parseDeletion(text.slice(start, end));
    start = end + 1;
    if (deletion === null) continue;
    const phrase = phraseOf(deletion);
    const shared = phrases.get(phrase) ?? phrase;
    phrases.set(phrase, shared);
    reasons.set(deletion.recid, shared);
  }
  return { records: reasons.size, reasonFor: (recid) => reasons.get(recid) };
}

export async function loadDeletions(
  index: ZenodoIndex,
  { version_id, deletions }: Pick<Manifest, "version_id" | "deletions">,
): Promise<DeletionReasons | null> {
  if (deletions === null) return null;
  const name = deletionsName(version_id);
  const text = await index.read(name);
  const loaded = text === null ? null : deletionReasons(text);
  if (loaded?.records !== deletions.records) {
    const found = loaded === null ? "is missing" : `lists ${loaded.records}`;
    throw new Error(
      `${name} ${found}, but its manifest counts ${deletions.records} deleted records`,
    );
  }
  return loaded;
}

export async function carryDeletions(
  index: ZenodoIndex,
  from: Pick<Manifest, "version_id" | "deletions">,
  version: string,
): Promise<DeletionReasons | null> {
  const loaded = await loadDeletions(index, from);
  if (loaded === null) return null;
  const text = await index.read(deletionsName(from.version_id));
  if (text === null) throw new Error(`${deletionsName(from.version_id)} is missing`);
  await index.write(deletionsName(version), text);
  return loaded;
}

function phraseOf({ reason, date }: Deletion): string {
  return `deleted from Zenodo (${reason ?? "no reason given"})${date === null ? "" : ` on ${date}`}`;
}
