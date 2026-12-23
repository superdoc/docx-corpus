import { ConfigError } from "./config";

export function psqlInvocation(
  databaseUrl: string,
  path: string,
): { cmd: string[]; env: Record<string, string> } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new ConfigError("DATABASE_URL must be a postgres:// URL");
  }
  const env: Record<string, string> = {};
  if (url.password) {
    try {
      env.PGPASSWORD = decodeURIComponent(url.password);
    } catch {
      throw new ConfigError("DATABASE_URL password is not valid percent-encoding");
    }
    url.password = "";
  }
  const queryPassword = url.searchParams.get("password");
  if (queryPassword !== null) {
    env.PGPASSWORD = queryPassword;
    url.searchParams.delete("password");
  }
  return {
    cmd: [
      "psql",
      "--no-psqlrc",
      "--quiet",
      "-v",
      "ON_ERROR_STOP=1",
      "-d",
      url.toString(),
      "-f",
      path,
    ],
    env,
  };
}
