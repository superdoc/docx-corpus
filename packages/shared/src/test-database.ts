const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function testDatabaseUrl(): string | undefined {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) return undefined;
  const { hostname, pathname } = new URL(url);
  if (LOCAL_HOSTS.has(hostname) || /test/i.test(decodeURIComponent(pathname))) return url;
  throw new Error(
    `TEST_DATABASE_URL points at ${hostname}${pathname}. The tests delete rows, so use a local database or one whose name contains "test".`,
  );
}
