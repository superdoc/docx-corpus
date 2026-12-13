import { describe, expect, test } from "bun:test";
import { boolean, integer, nullable, oneOf, type RowOf, rows, text } from "../rows";

const ACCOUNT = {
  email: text,
  name: nullable(text),
  active_keys: integer,
  opted_in: boolean,
  match: oneOf(["content", "url"]),
};

const valid: RowOf<typeof ACCOUNT> = {
  email: "a@example.com",
  name: null,
  active_keys: 2,
  opted_in: true,
  match: "url",
};

describe("rows", () => {
  test("returns rows whose columns match", () => {
    const [row] = rows("accounts", ACCOUNT, [valid]);
    expect(row).toBe(valid);
    expect(rows("accounts", ACCOUNT, [])).toEqual([]);
  });

  test("names the query and the column that does not match", () => {
    expect(() => rows("accounts", ACCOUNT, [valid, { ...valid, active_keys: "2" }])).toThrow(
      'Query accounts returned a bad row 1: column "active_keys" should be an integer, got a string',
    );
  });

  test("rejects a missing column, as from a wrong alias", () => {
    const { email: _email, ...withoutEmail } = valid;
    expect(() => rows("accounts", ACCOUNT, [{ ...withoutEmail, mail: "a@example.com" }])).toThrow(
      'column "email" should be text, got no such column',
    );
  });

  test("rejects null in a column that is not nullable", () => {
    expect(() => rows("accounts", ACCOUNT, [{ ...valid, opted_in: null }])).toThrow(
      'column "opted_in" should be a boolean, got null',
    );
  });

  test("rejects bigint and fractional counts", () => {
    expect(() => rows("accounts", ACCOUNT, [{ ...valid, active_keys: 2n }])).toThrow(
      'column "active_keys" should be an integer, got a bigint',
    );
    expect(() => rows("accounts", ACCOUNT, [{ ...valid, active_keys: 1.5 }])).toThrow(
      'column "active_keys" should be an integer, got a fractional number',
    );
  });

  test("rejects a value outside the allowed set", () => {
    expect(() => rows("accounts", ACCOUNT, [{ ...valid, match: "other" }])).toThrow(
      'column "match" should be one of content, url, got a string',
    );
  });

  test("rejects a result that is not a list of rows", () => {
    expect(() => rows("accounts", ACCOUNT, { count: 1 })).toThrow(
      "Query accounts returned an object, not rows",
    );
    expect(() => rows("accounts", ACCOUNT, [null])).toThrow(
      "Query accounts returned null for row 0, not a row",
    );
  });
});
