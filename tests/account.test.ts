import { expect, test } from "bun:test";
import {
  ACCOUNT_MAX_AGE_MS,
  badgeExpiry,
  clerkCookieSuffix,
} from "../apps/site/src/lib/account.ts";

test("the cookie suffix matches the one Clerk derives from the publishable key", async () => {
  expect(await clerkCookieSuffix("pk_live_ZmFrZS1jbGVyay10ZXN0LmNsZXJrLmFjY291bnRzLmRldiQ=")).toBe(
    "qReyu04C",
  );
  expect(await clerkCookieSuffix("pk_test_Y2xlcmsuY2xlcmsuZGV2JA")).toBe("QvfNY2dr");
  expect(
    await clerkCookieSuffix("pk_test_ZW5vdWdoLWFscGFjYS04Mi5jbGVyay5hY2NvdW50cy5sY2xjbGVyay5jb20k"),
  ).toBe("jtYvyt_H");
  expect(
    await clerkCookieSuffix("pk_test_eHh4eHh4LXhhYWFhYS1hYS5jbGVyay5hY2NvdW50cy5sY2xjbGVyay5jb20k"),
  ).toBe("tZJdb-5s");
});

test("the header badge expires with the Clerk session, and within 7 days at most", () => {
  const now = Date.UTC(2026, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  expect(badgeExpiry(now, new Date(now + 2 * day))).toBe(now + 2 * day);
  expect(badgeExpiry(now, new Date(now + 30 * day))).toBe(now + ACCOUNT_MAX_AGE_MS);
  expect(badgeExpiry(now, undefined)).toBe(now + ACCOUNT_MAX_AGE_MS);
  expect(badgeExpiry(now, new Date(Number.NaN))).toBe(now + ACCOUNT_MAX_AGE_MS);
});
