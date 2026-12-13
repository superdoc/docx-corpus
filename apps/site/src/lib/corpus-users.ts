import entries from "../data/corpus-users.json";

export const STATUSES = ["confirmed", "probable", "scored", "mention", "ignored"] as const;
export type Status = (typeof STATUSES)[number];

export const GROUPS = [
  { id: "editors", label: "Editors, converters & libraries" },
  { id: "benchmarks", label: "Benchmarks & datasets" },
  { id: "research", label: "Research & papers" },
  { id: "companies", label: "Companies" },
] as const;
export type GroupId = (typeof GROUPS)[number]["id"];

export type CorpusUser = {
  name: string;
  url: string;
  kind: string;
  evidence_url: string;
  status: Status;
  title: string | undefined;
  group: GroupId | undefined;
  summary: string | undefined;
  featured: boolean;
  part_of: string | undefined;
};

export type RelatedLink = { title: string; url: string };

export type BuiltOnProject = {
  title: string;
  url: string;
  group: GroupId;
  summary: string;
  evidenceUrl: string;
  featured: boolean;
  related: RelatedLink[];
};

const SOURCE = "apps/site/src/data/corpus-users.json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function isWebUrl(value: string): boolean {
  if (/\s/.test(value) || !URL.canParse(value)) return false;
  const { protocol, hostname } = new URL(value);
  return (protocol === "https:" || protocol === "http:") && hostname.includes(".");
}

function parseEntry(entry: unknown, index: number): CorpusUser {
  if (!isRecord(entry)) throw new Error(`${SOURCE}: entry ${index} must be an object`);
  const status = STATUSES.find((s) => s === entry.status);
  const url = text(entry, "url");
  if (!status || !url) throw new Error(`${SOURCE}: entry ${index} needs a url and a status`);
  const evidenceUrl = text(entry, "evidence_url");
  if (!isWebUrl(url) || (evidenceUrl !== undefined && !isWebUrl(evidenceUrl))) {
    throw new Error(`${SOURCE}: entry ${index} needs absolute http(s) urls`);
  }
  const group = GROUPS.find((g) => g.id === entry.group)?.id;
  if (entry.group !== undefined && !group) {
    throw new Error(`${SOURCE}: entry ${index} has an unknown group`);
  }
  return {
    name: text(entry, "name") ?? url,
    url,
    kind: text(entry, "kind") ?? "",
    evidence_url: evidenceUrl ?? "",
    status,
    title: text(entry, "title"),
    group,
    summary: text(entry, "summary"),
    featured: entry.featured === true,
    part_of: text(entry, "part_of"),
  };
}

function parse(value: unknown): CorpusUser[] {
  if (!Array.isArray(value)) throw new Error(`${SOURCE} must hold an array`);
  const list: unknown[] = value;
  const users = list.map(parseEntry);
  const seen = new Set<string>();
  for (const user of users) {
    if (seen.has(user.url)) throw new Error(`${SOURCE}: ${user.url} is listed twice`);
    seen.add(user.url);
  }
  return users;
}

function buildProjects(users: CorpusUser[]): BuiltOnProject[] {
  const confirmed = users.filter((u) => u.status === "confirmed");
  const projects = new Map<string, BuiltOnProject>();
  for (const user of confirmed.filter((u) => !u.part_of)) {
    if (!user.title || !user.group || !user.summary || !user.evidence_url) {
      throw new Error(
        `${SOURCE}: ${user.name} is confirmed, so it needs a title, group, summary and evidence_url`,
      );
    }
    const related: RelatedLink[] = [];
    projects.set(user.url, {
      title: user.title,
      url: user.url,
      group: user.group,
      summary: user.summary,
      evidenceUrl: user.evidence_url,
      featured: user.featured,
      related,
    });
  }
  for (const user of confirmed) {
    if (!user.part_of) continue;
    const parent = projects.get(user.part_of);
    if (!parent || !user.title) {
      throw new Error(
        `${SOURCE}: ${user.name} needs a title and a part_of naming a confirmed project's url`,
      );
    }
    parent.related.push({ title: user.title, url: user.url });
  }
  return [...projects.values()].sort((a, b) =>
    a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
  );
}

export const corpusUsers: CorpusUser[] = parse(entries);

export const builtOnProjects: BuiltOnProject[] = buildProjects(corpusUsers);

export const featuredProjects: BuiltOnProject[] = builtOnProjects.filter((p) => p.featured);

export const projectGroups = GROUPS.map((group) => ({
  ...group,
  projects: builtOnProjects.filter((p) => p.group === group.id),
})).filter((group) => group.projects.length > 0);
