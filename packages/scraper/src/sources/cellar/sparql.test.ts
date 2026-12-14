import { createMemoryStorage } from "@docx-corpus/shared";
import { describe, expect, test } from "bun:test";
import { createSourceContext } from "../context";
import { fakeCellar, type FakeCellarOptions, fixtureRows, type Reply } from "./fake-cellar";
import { enumerationQuery, type Partition, rowsOf, selectPage, type SparqlOptions } from "./sparql";

const MAY: Partition = { name: "2023-05", from: "2023-05-01", to: "2023-06-01" };
const rows = await fixtureRows("sparql-2023-05.json");

function setup(server: Partial<FakeCellarOptions> = {}) {
  const fake = fakeCellar({ rows, ...server });
  let clock = 0;
  const ctx = createSourceContext({
    http: fake.http,
    env: {},
    storage: createMemoryStorage(),
    pacer: {
      rates: { "publications.europa.eu": { rps: 1 } },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  const options: SparqlOptions = {
    timeoutMs: 1000,
    attempts: 3,
    minLimit: 2,
    sleep: async () => {},
  };
  return { fake, ctx, options, clock: () => clock };
}

describe("the enumeration query", () => {
  test("matches the docx manifestation type and MIME type whether their literals are typed or plain", () => {
    const query = enumerationQuery(MAY, "", 10);
    expect(query).toContain('FILTER(STR(?t) = "docx")');
    expect(query).not.toContain('manifestation_type "docx"');
    expect(query).toContain(
      'FILTER(STR(?mime) = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml")',
    );
    expect(query).not.toContain('manifestationMimeType "');
  });

  test("keeps to Cellar items, ordered by the same string the keyset filter compares", () => {
    const query = enumerationQuery(MAY, "", 10);
    expect(query).toContain(
      'FILTER(STRSTARTS(STR(?item), "http://publications.europa.eu/resource/cellar/") && STR(?item) > "")',
    );
    expect(query).toContain("ORDER BY STR(?item)\n");
  });

  test("bounds each partition by work date and leaves the first and last open", () => {
    const query = (partition: Partition) =>
      enumerationQuery(partition, "", 10)
        .split("\n")
        .filter((line) => line.includes("FILTER(?date0"));
    expect(query(MAY)).toEqual([
      '  FILTER(?date0 >= "2023-05-01"^^xsd:date && ?date0 < "2023-06-01"^^xsd:date)',
    ]);
    expect(query({ name: "pre-2015", from: null, to: "2015-01-01" })).toEqual([
      '  FILTER(?date0 < "2015-01-01"^^xsd:date)',
    ]);
    expect(query({ name: "2023-07", from: "2023-07-01", to: null })).toEqual([
      '  FILTER(?date0 >= "2023-07-01"^^xsd:date)',
    ]);
  });

  test("escapes the keyset value it is given", () => {
    expect(enumerationQuery(MAY, 'a"b\\c\n\rd', 5)).toContain(
      '&& STR(?item) > "a\\"b\\\\c\\n\\rd")',
    );
  });
});

describe("reading SPARQL results", () => {
  test("reads plain, typed and typed-literal terms by their value", () => {
    const term = (extra: Record<string, string>) => ({
      results: { bindings: [{ size: { value: "61931", ...extra } }] },
    });
    const extras: Record<string, string>[] = [
      { type: "literal" },
      { type: "literal", datatype: "http://www.w3.org/2001/XMLSchema#unsignedLong" },
      { type: "typed-literal", datatype: "http://www.w3.org/2001/XMLSchema#integer" },
    ];
    for (const extra of extras) {
      expect(rowsOf(term(extra))).toEqual([{ size: "61931" }]);
    }
  });

  test("refuses anything that is not SPARQL JSON results", () => {
    for (const bad of [null, {}, { results: {} }, { results: { bindings: [1] } }]) {
      expect(rowsOf(bad)).toBeNull();
    }
    expect(rowsOf({ results: { bindings: [{ item: { type: "uri" } }] } })).toBeNull();
  });
});

describe("asking for a page", () => {
  test("posts the query with the corpus User-Agent and reads the rows", async () => {
    const requests: Headers[] = [];
    const { fake, ctx, options } = setup();
    const http = ctx.http;
    const page = await selectPage(
      MAY,
      "",
      4,
      {
        ...ctx,
        http: async (url, init) => {
          requests.push(new Headers(init.headers));
          return http(url, init);
        },
      },
      options,
    );
    expect(page.limit).toBe(4);
    expect(page.rows.map((row) => row["item"]?.slice(-13))).toEqual([
      "0001.01/DOC_1",
      "0002.01/DOC_1",
      "0001.01/DOC_1",
      "0002.01/DOC_1",
    ]);
    expect(fake.sparql).toEqual([{ from: "2023-05-01", to: "2023-06-01", after: "", limit: 4 }]);
    expect(requests[0]?.get("user-agent")).toBe(
      "docx-corpus (https://github.com/superdoc/docx-corpus)",
    );
    expect(requests[0]?.get("accept")).toBe("application/sparql-results+json");
  });

  test("halves the page on a server error, a gateway error or partial results", async () => {
    const replies: (() => Reply)[] = [
      () => new Response("timed out", { status: 500 }),
      () => new Response("bad gateway", { status: 504 }),
      () => Response.json({ results: { bindings: [] } }, { headers: { "X-SQL-State": "S1TAT" } }),
    ];
    for (const reply of replies) {
      const { fake, ctx, options } = setup({
        onSparql: (call) => (call.limit > 2 ? reply() : undefined),
      });
      const page = await selectPage(MAY, "", 8, ctx, options);
      expect(fake.sparql.map((call) => call.limit)).toEqual([8, 4, 2]);
      expect(page.limit).toBe(2);
      expect(page.rows).toHaveLength(2);
    }
  });

  test("gives up once the smallest page still gets gateway errors", async () => {
    const { fake, ctx, options } = setup({
      onSparql: () => new Response("bad gateway", { status: 504 }),
    });
    await expect(selectPage(MAY, "", 4, ctx, options)).rejects.toThrow(
      "Cellar SPARQL failed 3 times for 2023-05",
    );
    expect(fake.sparql.map((call) => call.limit)).toEqual([4, 2, 2, 2]);
  });

  test("asks again at the same size when the query outlasts the timeout, and counts each as a failure", async () => {
    const { fake, ctx, options } = setup({
      onSparql: (_call, at) => (at < 2 ? "timeout" : undefined),
    });
    const page = await selectPage(MAY, "", 4, ctx, options);
    expect(page).toMatchObject({ limit: 4, rows: { length: 4 } });
    expect(fake.sparql.map((call) => call.limit)).toEqual([4, 4, 4]);

    const stuck = setup({ onSparql: () => "timeout" });
    await expect(selectPage(MAY, "", 4, stuck.ctx, stuck.options)).rejects.toThrow(
      'Cellar SPARQL failed 3 times for 2023-05 after "" (the query took over 1000 ms)',
    );
    expect(stuck.fake.sparql.map((call) => call.limit)).toEqual([4, 4, 4]);
  });

  test("waits out Retry-After on a 429 and asks again at the same size", async () => {
    const { fake, ctx, options, clock } = setup({
      onSparql: (_call, at) =>
        at === 0
          ? new Response(null, { status: 429, headers: { "Retry-After": "120" } })
          : undefined,
    });
    const page = await selectPage(MAY, "", 3, ctx, options);
    expect(page.rows).toHaveLength(3);
    expect(fake.sparql.map((call) => call.limit)).toEqual([3, 3]);
    expect(clock()).toBeGreaterThanOrEqual(120_000);
  });

  test("retries a reply that is not SPARQL JSON, and stops at once on a refused query", async () => {
    const garbled = setup({
      onSparql: (_call, at) => (at === 0 ? new Response("<html>busy</html>") : undefined),
    });
    expect((await selectPage(MAY, "", 2, garbled.ctx, garbled.options)).rows).toHaveLength(2);
    expect(garbled.fake.sparql).toHaveLength(2);

    const refused = setup({ onSparql: () => new Response("syntax error", { status: 400 }) });
    await expect(selectPage(MAY, "", 2, refused.ctx, refused.options)).rejects.toThrow("HTTP 400");
    expect(refused.fake.sparql).toHaveLength(1);
  });

  test("throws when the run is stopped", async () => {
    const controller = new AbortController();
    const { ctx, options } = setup({
      onSparql: () => {
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      },
    });
    await expect(
      selectPage(MAY, "", 2, { ...ctx, signal: controller.signal }, options),
    ).rejects.toThrow("aborted");
  });
});
