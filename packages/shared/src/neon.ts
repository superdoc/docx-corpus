export const LOCAL_NEON_HOST = "db.localtest.me";
export const LOCAL_NEON_ENDPOINT = `http://${LOCAL_NEON_HOST}:4444/sql`;

type FetchEndpoint<O> = string | ((host: string, port: number | string, options?: O) => string);

export function routeLocalNeon<O>(config: { fetchEndpoint: FetchEndpoint<O> }): void {
  const neon = config.fetchEndpoint;
  config.fetchEndpoint = (host, port, options) => {
    if (host === LOCAL_NEON_HOST) return LOCAL_NEON_ENDPOINT;
    return typeof neon === "string" ? neon : neon(host, port, options);
  };
}
