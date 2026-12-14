import { describe, expect, test } from "bun:test";
import {
  candidateOf,
  datasetUrl,
  formatCursor,
  isPublishable,
  LICENSE_LABELS,
  licenseOf,
  OTHER_LICENSES,
  parseCursor,
  parseLocator,
  partitionsOf,
  versionOf,
} from "./catalog";
import { fixtureHits } from "./fake-dataverse";

const HOST = "dataverse.harvard.edu";
const RECORDING = new URL("expect/candidates.txt", import.meta.url);
const hits = await fixtureHits();

function hit(fileId: string) {
  const found = hits.find((entry) => entry.hit["file_id"] === fileId);
  if (found === undefined) throw new Error(`no fixture hit ${fileId}`);
  return found;
}

describe("partitions", () => {
  test("ask for one license at a time, then for every file under none of them", () => {
    const partitions = partitionsOf(["CC0 1.0", "CC BY 4.0"]);
    expect(partitions).toEqual([
      { name: "CC0 1.0", license: "CC0 1.0", filter: 'license:"CC0 1.0"' },
      { name: "CC BY 4.0", license: "CC BY 4.0", filter: 'license:"CC BY 4.0"' },
      { name: OTHER_LICENSES, license: null, filter: '-license:("CC0 1.0" OR "CC BY 4.0")' },
    ]);
  });

  test("start with the licenses the corpus may publish", () => {
    expect(LICENSE_LABELS.slice(0, 3)).toEqual(["CC0 1.0", "CC BY 4.0", "CC BY-SA 4.0"]);
    expect(partitionsOf(LICENSE_LABELS).map((p) => p.name)).toHaveLength(LICENSE_LABELS.length + 1);
  });

  test("escape quotes in a license label", () => {
    expect(partitionsOf(['Odd "name"'])[0]?.filter).toBe('license:"Odd \\"name\\""');
  });
});

describe("cursors", () => {
  test("read back what they write and refuse anything else", () => {
    const cursor = { partition: "CC BY-SA 4.0", start: 2000 };
    expect(parseCursor(formatCursor(cursor))).toEqual(cursor);
    for (const bad of [
      "",
      "null",
      "[]",
      '{"partition":"CC0 1.0"}',
      '{"partition":"CC0 1.0","start":-1}',
      '{"partition":"CC0 1.0","start":1.5}',
      '{"partition":1,"start":0}',
    ]) {
      expect(parseCursor(bad)).toBeNull();
    }
  });
});

describe("licenses", () => {
  test("map CC0, CC BY and CC BY-SA to SPDX ids, with the version from the label", () => {
    expect(licenseOf("CC0 1.0", null)).toEqual({
      id: "CC0-1.0",
      url: "https://creativecommons.org/publicdomain/zero/1.0/",
    });
    expect(licenseOf("CC BY 4.0", "cite me")).toEqual({
      id: "CC-BY-4.0",
      url: "https://creativecommons.org/licenses/by/4.0/",
      attribution: "cite me",
    });
    expect(licenseOf("CC BY-SA 4.0", null)).toEqual({
      id: "CC-BY-SA-4.0",
      url: "https://creativecommons.org/licenses/by-sa/4.0/",
    });
    expect(licenseOf("CC BY 3.0", null).id).toBe("CC-BY-3.0");
  });

  test("map the MIT label to its SPDX id", () => {
    expect(licenseOf("MIT", "cite me")).toEqual({
      id: "MIT",
      url: "https://opensource.org/license/MIT",
      attribution: "cite me",
    });
  });

  test("map Harvard's open data license labels to SPDX ids", () => {
    expect(licenseOf("PDDL-1.0", "cite me")).toEqual({
      id: "PDDL-1.0",
      url: "https://opendatacommons.org/licenses/pddl/1-0/",
      attribution: "cite me",
    });
    expect(licenseOf("ODC-By 1.0", null)).toEqual({
      id: "ODC-By-1.0",
      url: "https://opendatacommons.org/licenses/by/1-0/",
    });
    expect(licenseOf("ODbL 1.0", null)).toEqual({
      id: "ODbL-1.0",
      url: "https://opendatacommons.org/licenses/odbl/1-0/",
    });
    expect(licenseOf("OGL UK 3.0", null)).toEqual({
      id: "OGL-UK-3.0",
      url: "https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/",
    });
  });

  test("leave custom terms, non-commercial, no-derivatives and unknown licenses without an id", () => {
    for (const label of [
      "Custom Terms",
      "CC BY-NC 4.0",
      "CC BY-NC-SA 4.0",
      "CC BY-NC-ND 4.0",
      "CC BY-ND 4.0",
      "MIT License",
      "PDDL 1.0",
      "ODbL",
      "OGL UK 2.0",
      "CC BY",
      null,
    ]) {
      expect(licenseOf(label, "cite me")).toEqual({ id: null, attribution: "cite me" });
    }
  });

  test("let the corpus publish only CC0, CC BY, CC BY-SA, MIT and open data license files", () => {
    const publishable = [...LICENSE_LABELS, null].filter((label) =>
      isPublishable(licenseOf(label, null)),
    );
    expect(publishable).toEqual([
      "CC0 1.0",
      "CC BY 4.0",
      "CC BY-SA 4.0",
      "MIT",
      "PDDL-1.0",
      "ODC-By 1.0",
      "ODbL 1.0",
      "OGL UK 3.0",
    ]);
    expect(isPublishable(undefined)).toBe(false);
    expect(isPublishable({ id: "CC-BY-NC-4.0" })).toBe(false);
  });
});

describe("search hits", () => {
  test("become the candidates recorded for the fixture hits", async () => {
    const recorded = `${hits
      .map((entry) => JSON.stringify(candidateOf(entry.hit, entry.license, HOST)))
      .join("\n")}\n`;
    if (process.env.UPDATE_EXPECT === "1") await Bun.write(RECORDING, recorded);
    else expect(recorded).toBe(await Bun.file(RECORDING).text());
  });

  test("skip restricted files, files hosted elsewhere and files that are not docx", () => {
    expect(candidateOf(hit("7477596").hit, null, HOST)).toBeNull();
    expect(candidateOf(hit("9000003").hit, "CC BY 4.0", HOST)).toBeNull();
    expect(candidateOf(hit("9000004").hit, "CC BY 4.0", HOST)).toBeNull();
    const { hit: table } = hit("14104800");
    expect(candidateOf(table, "CC BY 4.0", "dataverse.example.org")).toBeNull();
    expect(candidateOf({ ...table, file_content_type: "application/pdf" }, null, HOST)).toBeNull();
    expect(candidateOf({ ...table, publicationStatuses: ["Draft"] }, null, HOST)).toBeNull();
    expect(candidateOf({ ...table, restricted: undefined }, null, HOST)).toBeNull();
    expect(candidateOf({ ...table, file_id: "12a" }, null, HOST)).toBeNull();
    expect(candidateOf({ ...table, size_in_bytes: -1 }, null, HOST)).toBeNull();
    expect(candidateOf({ ...table, dataset_persistent_id: "" }, null, HOST)).toBeNull();
  });

  test("point at the access API, the dataset page and the published size and MD5", () => {
    const candidate = candidateOf(hit("14104800").hit, "CC BY 4.0", HOST);
    expect(candidate).toMatchObject({
      collection: HOST,
      itemKey: "14104800",
      sourceUrl: "https://dataverse.harvard.edu/api/access/datafile/14104800",
      provenanceUrl:
        "https://dataverse.harvard.edu/dataset.xhtml?persistentId=doi%3A10.7910%2FDVN%2FAJR5EZ",
      filename: "Table S1.docx",
      expected: {
        sizeBytes: 13273,
        checksum: { algorithm: "md5", hex: "aec0bbe5dca3473f515f83ed6a489751" },
      },
      license: { id: "CC-BY-4.0" },
    });
    expect(candidate?.locator).toMatchObject({
      dataset_pid: "doi:10.7910/DVN/AJR5EZ",
      file_pid: null,
      version: "3",
      license: "CC BY 4.0",
    });
    expect(datasetUrl(HOST, "hdl:1902.1/123")).toBe(
      "https://dataverse.harvard.edu/dataset.xhtml?persistentId=hdl%3A1902.1%2F123",
    );
  });

  test("keep the file PID when the install mints one, and drop a garbled MD5", () => {
    const { hit: survey } = hit("2968911");
    expect(candidateOf(survey, "CC BY-SA 4.0", HOST)?.locator.file_pid).toBe(
      "doi:10.7910/DVN/2ZQQJI/GDUL2Q",
    );
    const garbled = candidateOf(
      { ...survey, md5: "nope", checksum: { type: "SHA-1", value: "x" } },
      null,
      HOST,
    );
    expect(garbled?.locator.md5).toBeNull();
    expect(garbled?.expected).toEqual({ sizeBytes: 17635 });
  });

  test("read the dataset version from the end of the citation", () => {
    expect(versionOf('A, 2026, "T", https://doi.org/x, Harvard Dataverse, V1')).toBe("1");
    expect(versionOf('A, 2026, "T, V9, odd", https://doi.org/x, Harvard Dataverse, V12')).toBe(
      "12",
    );
    expect(versionOf('A, 2017, "T", Harvard Dataverse, V3, UNF:6:abc== [fileUNF]')).toBe("3");
    expect(versionOf('A, 2026, "T", Harvard Dataverse, V2.1')).toBe("2.1");
    expect(versionOf("no version")).toBeNull();
  });
});

describe("locators", () => {
  test("read back from JSON and refuse a field of the wrong type", () => {
    const locators = hits.flatMap(
      (entry) => candidateOf(entry.hit, entry.license, HOST)?.locator ?? [],
    );
    expect(locators.length).toBeGreaterThan(10);
    for (const locator of locators) {
      expect(parseLocator(JSON.parse(JSON.stringify(locator)))).toEqual(locator);
    }
    const [locator] = locators;
    for (const change of [
      { v: 2 },
      { host: "" },
      { file_id: "x1" },
      { file_pid: 1 },
      { dataset_pid: null },
      { version: 3 },
      { size: -1 },
      { size: 1.5 },
      { md5: "abc" },
      { license: undefined },
    ]) {
      expect(parseLocator({ ...locator, ...change })).toBeNull();
    }
  });
});
