export interface Column<T> {
  readonly expected: string;
  readonly is: (value: unknown) => value is T;
}

type Columns = Record<string, Column<unknown>>;

export type RowOf<C extends Columns> = {
  [K in keyof C]: C[K] extends Column<infer T> ? T : never;
};

function column<T>(expected: string, is: (value: unknown) => value is T): Column<T> {
  return { expected, is };
}

export const text = column("text", (value): value is string => typeof value === "string");

export const integer = column(
  "an integer",
  (value): value is number => typeof value === "number" && Number.isInteger(value),
);

export const boolean = column("a boolean", (value): value is boolean => typeof value === "boolean");

export function nullable<T>(inner: Column<T>): Column<T | null> {
  return column(
    `${inner.expected} or null`,
    (value): value is T | null => value === null || inner.is(value),
  );
}

export function oneOf<const T extends string>(values: readonly T[]): Column<T> {
  return column(`one of ${values.join(", ")}`, (value): value is T =>
    values.some((allowed) => allowed === value),
  );
}

function describe(value: unknown): string {
  if (value === undefined) return "no such column";
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  if (value instanceof Date) return "a Date";
  if (typeof value === "number" && !Number.isInteger(value)) return "a fractional number";
  return typeof value === "object" ? "an object" : `a ${typeof value}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertRow<C extends Columns>(
  query: string,
  columns: C,
  row: unknown,
  index: number,
): asserts row is RowOf<C> {
  if (!isRecord(row)) {
    throw new Error(`Query ${query} returned ${describe(row)} for row ${index}, not a row`);
  }
  for (const [name, { expected, is }] of Object.entries(columns)) {
    const value = row[name];
    if (!is(value)) {
      throw new Error(
        `Query ${query} returned a bad row ${index}: column "${name}" should be ${expected}, got ${describe(value)}`,
      );
    }
  }
}

export function rows<C extends Columns>(query: string, columns: C, result: unknown): RowOf<C>[] {
  if (!Array.isArray(result)) {
    throw new Error(`Query ${query} returned ${describe(result)}, not rows`);
  }
  return result.map((row: unknown, index) => {
    assertRow(query, columns, row, index);
    return row;
  });
}
