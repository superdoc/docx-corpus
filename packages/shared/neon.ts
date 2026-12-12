/**
 * Local development for code that queries through @neondatabase/serverless. Its HTTP driver
 * can't reach plain Postgres, so docker-compose.yml runs a Neon HTTP proxy for the local
 * database on port 4444. A connection string whose host is LOCAL_NEON_HOST, which resolves to
 * 127.0.0.1 and ::1, is sent there; every other host goes to Neon as before.
 */

export const LOCAL_NEON_HOST = "db.localtest.me";
export const LOCAL_NEON_ENDPOINT = `http://${LOCAL_NEON_HOST}:4444/sql`;

type FetchEndpoint<O> = string | ((host: string, port: number | string, options?: O) => string);

/** Call once with the driver's `neonConfig`. */
export function routeLocalNeon<O>(config: { fetchEndpoint: FetchEndpoint<O> }): void {
  const neon = config.fetchEndpoint;
  config.fetchEndpoint = (host, port, options) => {
    if (host === LOCAL_NEON_HOST) return LOCAL_NEON_ENDPOINT;
    return typeof neon === "string" ? neon : neon(host, port, options);
  };
}
