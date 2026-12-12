import { afterEach, describe, expect, test } from "bun:test";
import { LOCAL_NEON_ENDPOINT, routeLocalNeon } from "@docx-corpus/shared/neon";
import { neon, neonConfig } from "@neondatabase/serverless";

routeLocalNeon(neonConfig);

async function endpointFor(url: string): Promise<string> {
  let requested = "";
  neonConfig.fetchFunction = (input: string) => {
    requested = input;
    return Promise.resolve(Response.json({ command: "SELECT", rowCount: 0, rows: [], fields: [] }));
  };
  await neon(url).query("SELECT 1 AS one");
  return requested;
}

describe("routeLocalNeon", () => {
  afterEach(() => {
    neonConfig.fetchFunction = undefined;
  });

  test("sends the docker compose database to the local proxy", async () => {
    expect(await endpointFor("postgres://postgres:postgres@db.localtest.me:5432/docx_corpus")).toBe(
      LOCAL_NEON_ENDPOINT,
    );
  });

  test("leaves Neon hosts on Neon", async () => {
    expect(
      await endpointFor(
        "postgres://app_a:pw@ep-cool-name-123456-pooler.us-east-2.aws.neon.tech/db",
      ),
    ).toBe("https://api.us-east-2.aws.neon.tech/sql");
  });
});
