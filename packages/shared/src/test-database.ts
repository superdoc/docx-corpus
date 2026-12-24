import type { SQL } from "bun";
import { eachManifestPage } from "./manifest";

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

export async function manifestIds(databaseUrl: string): Promise<string[]> {
  const ids: string[] = [];
  await eachManifestPage(databaseUrl, async (page) => void ids.push(...page));
  return ids;
}

export interface CuttableProxy {
  url: string;
  cut(): void;
  dropReplies(): Promise<void>;
  resumeReplies(): void;
  refuse(): void;
  accept(): void;
  stop(): void;
}

interface Link {
  upstream?: { write(chunk: Uint8Array): number; end(): void };
  pending: Uint8Array[];
}

export function cuttableProxy(databaseUrl: string): CuttableProxy {
  const target = new URL(databaseUrl);
  let dropped: (() => void) | undefined;
  const sockets = new Set<{ terminate(): void }>();
  const listen = (port: number) =>
    Bun.listen<Link>({
      hostname: "127.0.0.1",
      port,
      socket: {
        open(client) {
          client.data = { pending: [] };
          sockets.add(client);
          Bun.connect({
            hostname: target.hostname,
            port: Number(target.port || 5432),
            socket: {
              data: (_upstream, chunk) => {
                if (dropped) dropped();
                else client.write(chunk);
              },
              close: () => void client.end(),
              error: () => void client.end(),
            },
          }).then(
            (upstream) => {
              sockets.add(upstream);
              client.data.upstream = upstream;
              for (const chunk of client.data.pending.splice(0)) upstream.write(chunk);
            },
            () => void client.end(),
          );
        },
        data(client, chunk) {
          if (client.data.upstream) client.data.upstream.write(chunk);
          else client.data.pending.push(new Uint8Array(chunk));
        },
        close(client) {
          client.data.upstream?.end();
        },
      },
    });
  let server: ReturnType<typeof listen> | undefined = listen(0);
  const port = server.port;
  const url = new URL(databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String(port);
  const cut = () => {
    for (const socket of sockets) socket.terminate();
    sockets.clear();
  };
  const refuse = () => {
    server?.stop(true);
    server = undefined;
  };
  return {
    url: url.toString(),
    cut,
    dropReplies: () =>
      new Promise<void>((resolve) => {
        dropped = resolve;
      }),
    resumeReplies() {
      dropped = undefined;
    },
    refuse,
    accept() {
      server ??= listen(port);
    },
    stop() {
      cut();
      refuse();
    },
  };
}

export async function applyWorkerRoles(
  admin: SQL,
  roles: { files: string; api: string },
): Promise<void> {
  const grants = await Bun.file(new URL("../../../db/worker-roles.sql", import.meta.url)).text();
  try {
    await admin.unsafe(
      grants
        .replaceAll(':"files_role"', roles.files)
        .replaceAll(":'files_role'", `'${roles.files}'`)
        .replaceAll(':"api_role"', roles.api)
        .replaceAll(":'api_role'", `'${roles.api}'`),
    );
  } catch (error) {
    await admin.unsafe("ROLLBACK");
    throw error;
  }
}
