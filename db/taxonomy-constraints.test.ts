import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import taxonomy from "../scripts/classification/taxonomy.json";

const dbDir = new URL("./", import.meta.url);
const read = (path: string) => Bun.file(new URL(path, dbDir)).text();

const constraints = {
  valid_document_type: {
    column: "document_type",
    ids: taxonomy.document_types.map((t) => t.id),
  },
  valid_document_topic: {
    column: "document_topic",
    ids: taxonomy.topics.map((t) => t.id),
  },
};

function allowedValues(sql: string, name: string, column: string): string[] | null {
  const pattern = new RegExp(
    `CONSTRAINT ${name} CHECK \\(\\s*${column} IS NULL OR ${column} IN \\(([^)]*)\\)`,
    "g",
  );
  const matches = [...sql.matchAll(pattern)];
  const last = matches.at(-1);
  if (!last) return null;
  return [...last[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

async function latestMigrationDefining(name: string) {
  const files = readdirSync(new URL("migrations/", dbDir))
    .filter((f) => f.endsWith(".sql"))
    .sort();
  let latest: string | null = null;
  for (const file of files) {
    if ((await read(`migrations/${file}`)).includes(`ADD CONSTRAINT ${name} `)) latest = file;
  }
  return latest;
}

describe("taxonomy CHECK constraints match scripts/classification/taxonomy.json", () => {
  for (const [name, { column, ids }] of Object.entries(constraints)) {
    test(`${name} in db/schema.sql`, async () => {
      expect(allowedValues(await read("schema.sql"), name, column)).toEqual(ids);
    });

    test(`${name} in the latest migration that adds it`, async () => {
      const file = await latestMigrationDefining(name);
      expect(file).not.toBeNull();
      expect(allowedValues(await read(`migrations/${file}`), name, column)).toEqual(ids);
    });
  }
});
