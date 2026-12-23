import { describe, expect, test } from "bun:test";
import { fixtureRecord } from "./fake-zenodo";
import {
  candidateFor,
  contentUrl,
  licenseOf,
  parseLocator,
  readRecord,
  type Right,
  type Skip,
  spdxOf,
  type ZenodoLocator,
} from "./records";

const SNAPSHOT = { version_id: "6e2e62dc", created: "2026-11-15T17:55:13+00:00" };

async function recordWith(patch: (record: Record<string, unknown>) => void = () => {}) {
  const record = await fixtureRecord();
  patch(record);
  return record;
}

const read = async (patch?: (record: Record<string, unknown>) => void) =>
  readRecord(await recordWith(patch), SNAPSHOT);

const right = (id: string | null, url: string | null = null): Right => ({ id, title: null, url });

describe("reading a dump record", () => {
  test("turns each .docx file of a public, published, latest record into a locator", async () => {
    const reading = await read();
    expect(reading).toEqual({
      kind: "docx",
      locators: [
        {
          v: 1,
          recid: "1000001",
          parent_id: "1000000",
          file_id: "5edfc5aa-36ab-4e26-b5da-1f8eb448e925",
          key: "article.docx",
          size: 509397,
          md5: "67908e130caf7e0d4e6c6c96c0c3f1a6",
          mimetype: "application/octet-stream",
          url: "https://zenodo.org/api/records/1000001/files/article.docx/content",
          doi: "10.5281/zenodo.1000001",
          is_latest: true,
          rights: [
            {
              id: "cc-by-4.0",
              title: "Creative Commons Attribution 4.0 International",
              url: "https://creativecommons.org/licenses/by/4.0/legalcode",
            },
          ],
          access: "open",
          snapshot: SNAPSHOT,
        },
      ],
    });
  });

  test("leaves out restricted, embargoed, unpublished, deleted and older versions", async () => {
    const cases: [Skip, (record: Record<string, unknown>) => void][] = [
      [
        "restricted",
        (r) => {
          r["access"] = { record: "public", files: "restricted", embargo: { active: false } };
        },
      ],
      [
        "restricted",
        (r) => {
          r["access"] = { record: "restricted", files: "restricted", embargo: { active: false } };
        },
      ],
      [
        "embargoed",
        (r) => {
          r["access"] = { record: "public", files: "restricted", embargo: { active: true } };
        },
      ],
      [
        "embargoed",
        (r) => {
          r["access"] = { record: "public", files: "public", embargo: { active: true } };
        },
      ],
      [
        "old-version",
        (r) => {
          r["versions"] = { is_latest: false, index: 1 };
        },
      ],
      [
        "unpublished",
        (r) => {
          r["is_published"] = false;
        },
      ],
      [
        "unpublished",
        (r) => {
          r["status"] = "draft";
        },
      ],
      [
        "deleted",
        (r) => {
          r["deletion_status"] = { is_deleted: true, status: "D" };
        },
      ],
      [
        "restricted",
        (r) => {
          r["files"] = { enabled: false, entries: {} };
        },
      ],
    ];
    for (const [skip, patch] of cases) expect(await read(patch)).toEqual({ kind: "skip", skip });
  });

  test("skips files that are not .docx, hidden, or lack a size or an MD5", async () => {
    const file = (key: string, extra: Record<string, unknown> = {}) => ({
      id: `id-${key}`,
      key,
      size: 10,
      checksum: "md5:0123456789abcdef0123456789abcdef",
      ...extra,
    });
    const reading = await read((r) => {
      r["files"] = {
        enabled: true,
        entries: [
          file("notes.doc"),
          file("table.DOCX"),
          file("template.dotx"),
          file("hidden.docx", { access: { hidden: true } }),
          file("unsized.docx", { size: "10" }),
          file("sha.docx", { checksum: "sha256:abc" }),
          file("a b (1).docx"),
        ],
      };
    });
    expect(reading.kind === "docx" ? reading.locators.map((l) => [l.key, l.url]) : []).toEqual([
      ["a b (1).docx", "https://zenodo.org/api/records/1000001/files/a%20b%20(1).docx/content"],
      ["table.DOCX", "https://zenodo.org/api/records/1000001/files/table.DOCX/content"],
    ]);
    expect(await read((r) => (r["files"] = { enabled: true, entries: [file("x.pdf")] }))).toEqual({
      kind: "skip",
      skip: "no-docx",
    });
  });

  test("reads record ids given as numbers, and refuses a record without ids", async () => {
    const numeric = await read((r) => {
      r["id"] = 1000001;
    });
    expect(numeric.kind === "docx" ? numeric.locators[0]?.recid : null).toBe("1000001");
    expect(await read((r) => delete r["parent"])).toEqual({ kind: "skip", skip: "unreadable" });
    expect(readRecord("x", SNAPSHOT)).toEqual({ kind: "skip", skip: "unreadable" });
  });

  test("keeps a free-text right with its link and no id", async () => {
    const reading = await read((r) => {
      r["metadata"] = {
        rights: [
          {
            title: { en: "Free to read, ask before reuse" },
            link: "https://example.org/terms",
          },
        ],
      };
    });
    expect(reading.kind === "docx" ? reading.locators[0]?.rights : null).toEqual([
      { id: null, title: "Free to read, ask before reuse", url: "https://example.org/terms" },
    ]);
  });
});

describe("licenses", () => {
  test("map Zenodo's open license ids to SPDX", () => {
    expect(spdxOf("cc-by-4.0")).toBe("CC-BY-4.0");
    expect(spdxOf("cc-by-1.0")).toBe("CC-BY-1.0");
    expect(spdxOf("cc-by-sa-4.0")).toBe("CC-BY-SA-4.0");
    expect(spdxOf("cc-by-3.0-us")).toBe("CC-BY-3.0-US");
    expect(spdxOf("cc-by-sa-2.1-jp")).toBe("CC-BY-SA-2.1-JP");
    expect(spdxOf("cc-by-2.5")).toBe("CC-BY-2.5");
    expect(spdxOf("CC0-1.0")).toBe("CC0-1.0");
    expect(spdxOf("mit")).toBe("MIT");
    expect(spdxOf("apache-2.0")).toBe("Apache-2.0");
    expect(spdxOf("gpl-2.0-only")).toBe("GPL-2.0-only");
    expect(spdxOf("odc-by-1.0")).toBe("ODC-By-1.0");
  });

  test("map the retired GNU ids to the version they named", () => {
    expect(spdxOf("gpl-2.0")).toBe("GPL-2.0-only");
    expect(spdxOf("lgpl-2.1")).toBe("LGPL-2.1-only");
    expect(spdxOf("lgpl-3.0")).toBe("LGPL-3.0-only");
    expect(spdxOf("agpl-3.0")).toBe("AGPL-3.0-only");
  });

  test("map OSI-approved and Open Definition conformant ids to SPDX", () => {
    expect(spdxOf("ofl-1.1")).toBe("OFL-1.1");
    expect(spdxOf("ofl-1.1-no-rfn")).toBe("OFL-1.1-no-RFN");
    expect(spdxOf("bsl-1.0")).toBe("BSL-1.0");
    expect(spdxOf("lgpl-2.1-or-later")).toBe("LGPL-2.1-or-later");
    expect(spdxOf("mpl-1.1")).toBe("MPL-1.1");
    expect(spdxOf("postgresql")).toBe("PostgreSQL");
    expect(spdxOf("upl-1.0")).toBe("UPL-1.0");
    expect(spdxOf("cecill-2.1")).toBe("CECILL-2.1");
    expect(spdxOf("ogl-uk-3.0")).toBe("OGL-UK-3.0");
    expect(spdxOf("ogl-canada-2.0")).toBe("OGL-Canada-2.0");
    expect(spdxOf("pddl-1.0")).toBe("PDDL-1.0");
    expect(spdxOf("odbl-1.0")).toBe("ODbL-1.0");
    expect(spdxOf("lal-1.3")).toBe("LAL-1.3");
    expect(spdxOf("gfdl-1.3-no-invariants-only")).toBe("GFDL-1.3-no-invariants-only");
    expect(spdxOf("gfdl-1.3-no-invariants-or-later")).toBe("GFDL-1.3-no-invariants-or-later");
  });

  test("map Zenodo's own ids for OSI-approved licenses to the SPDX license they name", () => {
    expect(spdxOf("qtpl")).toBe("QPL-1.0");
    expect(spdxOf("lucent-plan9")).toBe("LPL-1.0");
    expect(spdxOf("wxwindows")).toBe("LGPL-2.0-or-later WITH WxWindows-exception-3.1");
  });

  test("give no id to non-commercial, no-derivatives, other-* and unknown licenses", () => {
    for (const id of [
      "cc-by-nc-4.0",
      "cc-by-nd-4.0",
      "cc-by-nc-nd-4.0",
      "cc-by-nc-sa-4.0",
      "cc-by-nc-nd-1.0",
      "other-open",
      "other-pd",
      "other-closed",
      "other-nc",
      "other-at",
      "wtfpl",
      "gpl-1.0-only",
      "bsd-4-clause",
      "gfdl-1.3-only",
      "gfdl-1.3-invariants-only",
      "gfdl-1.2-no-invariants-only",
      "lal-1.2",
      "ofl-1.0",
      "ogl-uk-1.0",
      "cecill-b",
      "lgpl-2.1+",
      "cc-by",
      "cc-by-9.9",
      "cc-by-9.9-xyz",
      "cc-by-4.0-us",
      "cc-by-sa-2.1",
      "constructor",
      "__proto__",
      null,
    ]) {
      expect(spdxOf(id)).toBeNull();
    }
  });

  test("need every right on a record to be open, and keep the URL of a single right", () => {
    const url = "https://creativecommons.org/licenses/by/4.0/legalcode";
    expect(licenseOf([right("cc-by-4.0", url)])).toEqual({ id: "CC-BY-4.0", url });
    expect(licenseOf([right("cc-by-4.0"), right("mit")])).toEqual({ id: "CC-BY-4.0 AND MIT" });
    expect(licenseOf([right("cc0-1.0"), right("cc0-1.0")])).toEqual({ id: "CC0-1.0" });
    expect(licenseOf([right("cc-by-4.0"), right("cc-by-nc-4.0")])).toEqual({ id: null });
    expect(licenseOf([right(null, "https://example.org/terms")])).toEqual({
      id: null,
      url: "https://example.org/terms",
    });
    expect(licenseOf([right("cc-by-nd-4.0")])).toEqual({ id: null });
    expect(licenseOf([])).toEqual({ id: null });
  });
});

describe("candidates and locators", () => {
  const locator = async (): Promise<ZenodoLocator> => {
    const reading = await read();
    const found = reading.kind === "docx" ? reading.locators[0] : undefined;
    if (found === undefined) throw new Error("the fixture has no docx");
    return found;
  };

  test("carry the item key, URLs, expected size and MD5, and license", async () => {
    const found = await locator();
    expect(candidateFor(found)).toEqual({
      collection: "records",
      itemKey: "1000001:5edfc5aa-36ab-4e26-b5da-1f8eb448e925",
      locator: found,
      sourceUrl: contentUrl("1000001", "article.docx"),
      provenanceUrl: "https://zenodo.org/records/1000001",
      filename: "article.docx",
      expected: {
        sizeBytes: 509397,
        checksum: { algorithm: "md5", hex: "67908e130caf7e0d4e6c6c96c0c3f1a6" },
      },
      license: {
        id: "CC-BY-4.0",
        url: "https://creativecommons.org/licenses/by/4.0/legalcode",
      },
    });
  });

  test("read back from JSON and refuse anything malformed", async () => {
    const found = await locator();
    expect(parseLocator(JSON.parse(JSON.stringify(found)))).toEqual(found);
    const broken: Record<string, unknown>[] = [
      { ...found, v: 2 },
      { ...found, recid: "abc" },
      { ...found, md5: "xyz" },
      { ...found, size: -1 },
      { ...found, is_latest: false },
      { ...found, rights: [{ id: 1, title: null, url: null }] },
      { ...found, rights: "cc-by-4.0" },
      { ...found, snapshot: { version_id: "x" } },
      { ...found, doi: 5 },
    ];
    for (const value of broken) expect(parseLocator(value)).toBeNull();
  });
});
