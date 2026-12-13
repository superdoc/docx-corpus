import { expect, test } from "bun:test";
import { psqlInvocation } from "../psql";

test("psql gets the password through PGPASSWORD, not its arguments", () => {
  const fromUserinfo = psqlInvocation(
    "postgres://u:p%40ss@db.test:5432/corpus?sslmode=require",
    "f.sql",
  );
  expect(fromUserinfo.cmd).toContain("postgres://u@db.test:5432/corpus?sslmode=require");
  expect(fromUserinfo.env).toEqual({ PGPASSWORD: "p@ss" });
  const fromQuery = psqlInvocation("postgres://u@db.test/corpus?password=secret", "f.sql");
  expect(fromQuery.cmd.join(" ")).not.toContain("secret");
  expect(fromQuery.env).toEqual({ PGPASSWORD: "secret" });
  expect(psqlInvocation("postgres://u@db.test/corpus", "f.sql").env).toEqual({});
  expect(() => psqlInvocation("postgres://u:50%off@db.test/corpus", "f.sql")).toThrow(
    "DATABASE_URL password is not valid percent-encoding",
  );
});

test("psql rejects a DATABASE_URL that is not a URL", () => {
  expect(() => psqlInvocation("not a url", "f.sql")).toThrow(
    "DATABASE_URL must be a postgres:// URL",
  );
});
