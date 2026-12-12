export const CLIENT_KINDS = ["browser", "curl-wget", "python", "node", "other"] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

export const LIMITS = [10, 50, 100, 500, 1000, 5000] as const;
export const RETENTION_DAYS = 30;
export const SHARDS = 16;

export interface Download {
  ip: string;
  kind: ClientKind;
  day: string;
}

export interface DayUsage {
  day: string;
  clients: number;
  downloads: number;
  limits: { limit: number; clients: number; excess: number }[];
  kinds: { kind: ClientKind; downloads: number }[];
}

export interface UsageReport {
  retention_days: number;
  days: {
    day: string;
    downloads: number;
    clients: number;
    limits: { limit: number; clients_over: number; downloads_over: number }[];
    client_kinds: { kind: ClientKind; downloads: number; share: number }[];
  }[];
}

export interface Meter {
  record(download: Download): Promise<number>;
  usage(): Promise<UsageReport>;
}

export interface UsageShard {
  record(day: string, client: string, kind: ClientKind): Promise<number>;
  usage(): Promise<DayUsage[]>;
}

export function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function clientKind(userAgent: string | null): ClientKind {
  const ua = (userAgent ?? "").toLowerCase();
  if (/^(curl|wget)/.test(ua)) return "curl-wget";
  if (/python|aiohttp/.test(ua)) return "python";
  if (/^(node|undici|axios|got|bun|deno)\b/.test(ua)) return "node";
  if (ua.startsWith("mozilla/") && !/bot|crawl|spider|headless/.test(ua)) return "browser";
  return "other";
}

export function clientAddress(ip: string): string {
  if (!ip.includes(":")) return ip;
  const groups = ipv6Groups(ip);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((group) => group.toString(16))
    .join(":")}::/64`;
}

function ipv6Groups(ip: string): number[] {
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip);
  const [, a = 0, b = 0, c = 0, d = 0] = dotted?.map(Number) ?? [];
  const text = dotted
    ? `${ip.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`
    : ip;
  const [head = "", tail = ""] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const hex = text.includes("::")
    ? [...left, ...Array.from({ length: 8 - left.length - right.length }, () => "0"), ...right]
    : left;
  return hex.map((group) => Number.parseInt(group, 16) || 0);
}

const encoder = new TextEncoder();

async function hmac(key: BufferSource, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
}

export async function clientHash(secret: string, day: string, ip: string): Promise<string> {
  const dailyKey = await hmac(encoder.encode(secret), day);
  const digest = new Uint8Array(await hmac(dailyKey, clientAddress(ip)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createMeter(
  secret: string | undefined,
  shard: (index: number) => UsageShard,
): Meter {
  return {
    async record({ ip, kind, day }) {
      if (!secret) throw new Error("METER_SECRET is not set");
      const client = await clientHash(secret, day, ip);
      return shard(Number.parseInt(client.slice(0, 1), 16) % SHARDS).record(day, client, kind);
    },
    async usage() {
      const shards = await Promise.all(Array.from({ length: SHARDS }, (_, i) => shard(i).usage()));
      return mergeUsage(shards.flat());
    },
  };
}

export function mergeUsage(parts: DayUsage[]): UsageReport {
  const days = new Map<string, DayUsage>();
  for (const part of parts) {
    const total = days.get(part.day);
    if (!total) {
      days.set(part.day, structuredClone(part));
      continue;
    }
    total.clients += part.clients;
    total.downloads += part.downloads;
    for (const { limit, clients, excess } of part.limits) {
      const row = total.limits.find((entry) => entry.limit === limit);
      if (row) {
        row.clients += clients;
        row.excess += excess;
      } else total.limits.push({ limit, clients, excess });
    }
    for (const { kind, downloads } of part.kinds) {
      const row = total.kinds.find((entry) => entry.kind === kind);
      if (row) row.downloads += downloads;
      else total.kinds.push({ kind, downloads });
    }
  }
  return {
    retention_days: RETENTION_DAYS,
    days: [...days.values()]
      .sort((a, b) => b.day.localeCompare(a.day))
      .map((day) => {
        const kindTotal = day.kinds.reduce((sum, row) => sum + row.downloads, 0);
        return {
          day: day.day,
          downloads: day.downloads,
          clients: day.clients,
          limits: LIMITS.map((limit) => {
            const row = day.limits.find((entry) => entry.limit === limit);
            return { limit, clients_over: row?.clients ?? 0, downloads_over: row?.excess ?? 0 };
          }),
          client_kinds: CLIENT_KINDS.map((kind) => {
            const downloads = day.kinds.find((entry) => entry.kind === kind)?.downloads ?? 0;
            const share = kindTotal ? Math.round((downloads / kindTotal) * 1000) / 1000 : 0;
            return { kind, downloads, share };
          }),
        };
      }),
  };
}
