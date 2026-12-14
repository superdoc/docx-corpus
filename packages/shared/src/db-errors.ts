const LOST_CONNECTION_CODES = new Set([
  "ERR_POSTGRES_CONNECTION_CLOSED",
  "ERR_POSTGRES_CONNECTION_FAILED",
  "ERR_POSTGRES_CONNECTION_REFUSED",
  "ERR_POSTGRES_CONNECTION_TIMEOUT",
  "ERR_POSTGRES_IDLE_TIMEOUT",
  "ERR_POSTGRES_LIFETIME_TIMEOUT",
]);

const LOST_CONNECTION_STATES = new Set([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "57P01",
  "57P02",
  "57P03",
]);

const RETRYABLE_STATES = new Set(["40001", "40P01", "53300"]);

const SQLSTATE = /^[0-9A-Z]{5}$/;

function stringField(err: object, name: string): string | undefined {
  const value: unknown = name in err ? Reflect.get(err, name) : undefined;
  return typeof value === "string" ? value : undefined;
}

function sqlState(err: object): string | undefined {
  return [stringField(err, "errno"), stringField(err, "code")].find(
    (value) => value !== undefined && SQLSTATE.test(value),
  );
}

export function isLostConnection(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = stringField(err, "code");
  const state = sqlState(err);
  return (
    (code !== undefined && LOST_CONNECTION_CODES.has(code)) ||
    (state !== undefined && LOST_CONNECTION_STATES.has(state))
  );
}

export function isTransientDbError(err: unknown): boolean {
  if (isLostConnection(err)) return true;
  if (typeof err !== "object" || err === null) return false;
  const state = sqlState(err);
  return state !== undefined && RETRYABLE_STATES.has(state);
}
