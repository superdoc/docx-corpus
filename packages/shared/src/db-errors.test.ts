import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { isLostConnection, isTransientDbError } from "./db-errors";
import { cuttableProxy, testDatabaseUrl } from "./test-database";

const client = (code: string, message: string) => new SQL.PostgresError(message, { code });

const server = (errno: string, message: string, severity = "ERROR") =>
  new SQL.PostgresError(message, { code: "ERR_POSTGRES_SERVER_ERROR", errno, severity });

describe("a database error", () => {
  test("is transient for a lost connection, a busy server or a lost race, never anything else", () => {
    const cases: [string, unknown][] = [
      ["closed", client("ERR_POSTGRES_CONNECTION_CLOSED", "Connection closed")],
      ["refused", client("ERR_POSTGRES_CONNECTION_REFUSED", "Failed to connect")],
      ["connect timeout", client("ERR_POSTGRES_CONNECTION_TIMEOUT", "Connection timeout after 2s")],
      ["idle timeout", client("ERR_POSTGRES_IDLE_TIMEOUT", "Idle timeout reached")],
      [
        "admin shutdown",
        server("57P01", "terminating connection due to administrator command", "FATAL"),
      ],
      ["crash shutdown", server("57P02", "terminating connection because of crash", "FATAL")],
      ["starting up", server("57P03", "the database system is starting up", "FATAL")],
      ["link failure", server("08006", "connection failure")],
      ["rejected", server("08004", "server rejected the connection", "FATAL")],
      ["commit unknown", server("08007", "transaction resolution unknown")],
      ["protocol", server("08P01", "invalid frontend message type", "FATAL")],
      ["too many", server("53300", "too many connections for role", "FATAL")],
      ["serialization", server("40001", "could not serialize access")],
      ["deadlock", server("40P01", "deadlock detected")],
      ["node-pg style", Object.assign(new Error("terminating"), { code: "57P01" })],
      ["auth", server("28P01", 'password authentication failed for user "x"', "FATAL")],
      ["missing table", server("42P01", 'relation "nope" does not exist')],
      ["missing column", server("42703", 'column "nope" does not exist')],
      [
        "unique",
        server("23505", 'duplicate key value violates unique constraint "documents_pkey"'),
      ],
      [
        "syntax",
        new SQL.PostgresError('syntax error at or near "SELEC"', {
          code: "ERR_POSTGRES_SYNTAX_ERROR",
          errno: "42601",
        }),
      ],
      ["message only", new Error("Connection closed")],
      ["socket reset", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
      ["string", "ERR_POSTGRES_CONNECTION_CLOSED"],
      ["null", null],
    ];
    expect(
      Object.fromEntries(
        cases.map(([name, err]) => [name, [isTransientDbError(err), isLostConnection(err)]]),
      ),
    ).toEqual({
      closed: [true, true],
      refused: [true, true],
      "connect timeout": [true, true],
      "idle timeout": [true, true],
      "admin shutdown": [true, true],
      "crash shutdown": [true, true],
      "starting up": [true, true],
      "link failure": [true, true],
      rejected: [true, true],
      "commit unknown": [true, true],
      protocol: [false, false],
      "too many": [true, false],
      serialization: [true, false],
      deadlock: [true, false],
      "node-pg style": [true, true],
      auth: [false, false],
      "missing table": [false, false],
      "missing column": [false, false],
      unique: [false, false],
      syntax: [false, false],
      "message only": [false, false],
      "socket reset": [false, false],
      string: [false, false],
      null: [false, false],
    });
  });
});

const describeDb = describe.skipIf(!testDatabaseUrl());

async function failure(work: () => Promise<unknown>): Promise<unknown> {
  try {
    await work();
  } catch (err) {
    return err;
  }
  throw new Error("expected the work to fail");
}

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;

const shape = (err: unknown) => ({
  name: field(err, "name"),
  code: field(err, "code"),
  errno: field(err, "errno"),
  message: field(err, "message"),
  transient: isTransientDbError(err),
});

describeDb("what Bun's SQL client throws", () => {
  const databaseUrl = testDatabaseUrl() ?? "";

  test("when the server terminates the backend mid-transaction is transient", async () => {
    const sql = new SQL({ url: databaseUrl, max: 1 });
    const admin = new SQL({ url: databaseUrl, max: 1 });
    try {
      const err = await failure(() =>
        sql.begin(async (tx) => {
          const rows: unknown = await tx`SELECT pg_backend_pid() AS pid`;
          const pid = field(Array.isArray(rows) ? rows[0] : undefined, "pid");
          const sleeping = tx`SELECT pg_sleep(5)`.execute();
          await Bun.sleep(100);
          await admin`SELECT pg_terminate_backend(${pid})`;
          await sleeping;
        }),
      );
      expect(shape(err)).toEqual({
        name: "PostgresError",
        code: "ERR_POSTGRES_SERVER_ERROR",
        errno: "57P01",
        message: "terminating connection due to administrator command",
        transient: true,
      });
    } finally {
      await sql.close();
      await admin.close();
    }
  });

  test("when the socket drops mid-transaction is transient", async () => {
    const proxy = cuttableProxy(databaseUrl);
    const sql = new SQL({ url: proxy.url, max: 1 });
    try {
      const err = await failure(() =>
        sql.begin(async (tx) => {
          const sleeping = tx`SELECT pg_sleep(5)`.execute();
          await Bun.sleep(100);
          proxy.cut();
          await sleeping;
        }),
      );
      expect(shape(err)).toEqual({
        name: "PostgresError",
        code: "ERR_POSTGRES_CONNECTION_CLOSED",
        errno: undefined,
        message: "Connection closed",
        transient: true,
      });
    } finally {
      await sql.close();
      proxy.stop();
    }
  });

  test("for a missing table or a duplicate key is not transient", async () => {
    const sql = new SQL({ url: databaseUrl, max: 1 });
    try {
      const missing = await failure(() => sql`SELECT * FROM no_such_table`);
      const duplicate = await failure(() =>
        sql.begin(async (tx) => {
          await tx`CREATE TEMP TABLE once (id int PRIMARY KEY) ON COMMIT DROP`;
          await tx`INSERT INTO once VALUES (1)`;
          await tx`INSERT INTO once VALUES (1)`;
        }),
      );
      expect([missing, duplicate].map(shape)).toMatchObject([
        { errno: "42P01", transient: false },
        { errno: "23505", transient: false },
      ]);
    } finally {
      await sql.close();
    }
  });
});
