import { expect, test } from "bun:test";
import { ROBOTS_TXT } from "../apps/site/src/lib/robots.ts";

test("/documents/ and /extracted/ stay crawlable so crawlers see their noindex header", () => {
  expect(ROBOTS_TXT).not.toMatch(/^Disallow:\s*\/(documents|extracted)/m);
  const everyone = ROBOTS_TXT.split("User-agent: *\n")[1]?.split("\n\n")[0];
  expect(everyone).toContain("Allow: /");
  expect(everyone).not.toContain("Disallow:");
});
