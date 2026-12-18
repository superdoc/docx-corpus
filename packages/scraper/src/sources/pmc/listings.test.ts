import { createMemoryStorage } from "@docx-corpus/shared";
import { expect, test } from "bun:test";
import { createSourceContext } from "../context";
import type { Http } from "../types";
import { objectListing } from "./fake-pmc";
import { possibleSupplements } from "./listings";

const articles = Array.from({ length: 40 }, (_, i) => ({ pmcid: 100 + i, versions: [1, 2] }));
const first = "PMC100.2/";
const keys = [
  "PMC100.2/PMC100.2.json",
  "PMC101.2/PMC101.2.json",
  "PMC101.2/extra + %.DoCx",
  "PMC102.1/PMC102.1.json",
  "PMC103.2/image.jpg",
  "PMC104.2/PMC104.2.json",
];
const listing = objectListing(first, keys, true);

function scan(http: Http, signal = new AbortController().signal) {
  let clock = 0;
  const context = createSourceContext({
    env: {},
    storage: createMemoryStorage(),
    signal,
    http,
    pacer: {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
    },
  });
  return possibleSupplements(articles, context, { attempts: 1 });
}

test("keeps split versions, unlisted versions and versions without a JSON marker, and bounds sparse scans", async () => {
  const starts: string[] = [];
  const kept = await scan(async (url) => {
    const after = new URL(url).searchParams.get("start-after") ?? "";
    starts.push(after);
    if (after === first) return new Response(listing);
    return new Response(
      objectListing(after, ["PMC105.2/PMC105.2.json", "PMC106.2/PMC106.2.json"], true),
    );
  });
  expect(starts).toEqual([first, "PMC105.2/"]);
  expect(kept).toEqual(articles.filter(({ pmcid }) => pmcid !== 100 && pmcid !== 105));
});

test("falls back to metadata if the listing is denied, malformed, unordered or for a different range", async () => {
  for (const xml of [
    listing.slice(0, -10),
    listing.replace("KeyCount>6", "KeyCount>5"),
    listing.replace("<EncodingType>url", "<EncodingType>none"),
    listing.replace(first, "PMC99.2/"),
    listing.replace("true", "maybe"),
    listing.replace("%25", "%ZZ"),
    listing.replace("<Key>", "<Key>bogus</Key><Key>"),
    listing.replace("<Contents>", "<Delimiter>/</Delimiter><Contents>"),
    listing.replace("<ListBucketResult", "<!DOCTYPE ListBucketResult><ListBucketResult"),
    listing.replace("<Prefix>PMC", "<Prefix><![CDATA[PMC]]>"),
    objectListing(first, [...keys].reverse()),
    objectListing(first, [...keys, ...keys]),
    objectListing(first, []),
  ]) {
    expect(await scan(async () => new Response(xml))).toEqual(articles);
  }
  expect(await scan(async () => new Response(null, { status: 403 }))).toEqual(articles);
});

test("a stop during a listing does not fall back to metadata", async () => {
  const controller = new AbortController();
  await expect(
    scan(async () => {
      controller.abort(new Error("stopped"));
      return new Response(listing);
    }, controller.signal),
  ).rejects.toThrow("stopped");
});
