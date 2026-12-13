import { readFileSync } from "node:fs";
import { join } from "node:path";

type Status = "confirmed" | "probable" | "scored" | "mention" | "ignored";

type KnownUser = {
  name: string;
  url: string;
  kind: string;
  evidence_url: string;
  status: Status;
};

type Hit = {
  source: string;
  query: string;
  evidenceUrl: string;
  snippet: string;
};

type Candidate = {
  key: string;
  name: string;
  url: string;
  kind: string;
  stars: number | null;
  hits: Hit[];
};

type Json = Record<string, unknown>;

const EXCLUDED_OWNERS = new Set(["superdoc", "superdoc-dev", "harbour-enterprises"]);
const STATUSES: readonly Status[] = ["confirmed", "probable", "scored", "mention", "ignored"];
const TERMS =
  /docxcorp|docx-corpus|docx_corpus|neurotic_docx_bench|superdoc-dev|huggingface\.co\/datasets\/superdoc/i;
const USER_AGENT = "docx-corpus-user-finder (+https://github.com/superdoc/docx-corpus)";
const KNOWN_PATH = join(import.meta.dir, "data", "corpus-users.json");

const GITHUB_CODE_QUERIES = [
  '"docxcorp.us"',
  '"superdoc-dev/docx-corpus"',
  '"superdoc/docx-corpus"',
  '"neurotic_docx_bench-fixtures"',
  '"neurotic_docx_bench" -org:jandira-tech -user:arthrod',
];
const GITHUB_ISSUE_QUERIES = [
  '"docxcorp.us"',
  '"superdoc-dev/docx-corpus" -author:arthrod',
  '"neurotic_docx_bench-fixtures" -author:arthrod',
  '"neurotic_docx_bench" -author:arthrod -org:jandira-tech -user:arthrod',
];
const GITHUB_COMMIT_QUERIES = ["docxcorp", '"superdoc-dev/docx-corpus"', "neurotic_docx_bench"];
const HF_QUERIES = ["superdoc-dev/docx-corpus", "docxcorp.us", "neurotic_docx_bench"];
const OPENALEX_QUERIES = ["superdoc-dev", "docxcorp"];
const HN_QUERIES = ["docxcorp.us", "docxcorp", "superdoc-dev/docx-corpus"];

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function obj(value: unknown, key: string): Json {
  const child = isRecord(value) ? value[key] : undefined;
  return isRecord(child) ? child : {};
}

function str(value: unknown, key: string): string {
  const child = isRecord(value) ? value[key] : undefined;
  return typeof child === "string" ? child : "";
}

function num(value: unknown, key: string): number | null {
  const child = isRecord(value) ? value[key] : undefined;
  return typeof child === "number" ? child : null;
}

function bool(value: unknown, key: string): boolean {
  return isRecord(value) && value[key] === true;
}

function list(value: unknown, key?: string): unknown[] {
  const child = key === undefined ? value : isRecord(value) ? value[key] : undefined;
  return Array.isArray(child) ? child : [];
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function excerpt(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const match = TERMS.exec(flat);
  const start = match ? Math.max(0, match.index - max / 2) : 0;
  const cut = flat.slice(start, start + max);
  return `${start > 0 ? "…" : ""}${cut}${start + max < flat.length ? "…" : ""}`;
}

function githubKey(fullName: string): string {
  return `github.com/${fullName.toLowerCase()}`;
}

function keyFor(url: string): string {
  const hnItem = /news\.ycombinator\.com\/item\?(?:.*&)?id=(\d+)/i.exec(url);
  if (hnItem) return `news.ycombinator.com/item/${hnItem[1]}`;
  const clean = url
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  const github = /^github\.com\/([^/]+)\/([^/]+)/i.exec(clean);
  if (github) return githubKey(`${github[1]}/${github[2]}`);
  const hf = /^huggingface\.co\/(datasets\/|spaces\/)?([^/]+)\/([^/]+)/i.exec(clean);
  if (hf) return `huggingface.co/${(hf[1] ?? "").toLowerCase()}${hf[2]}/${hf[3]}`.toLowerCase();
  const arxiv = /^arxiv\.org\/(?:abs|html|pdf)\/(\d{4}\.\d{4,5})/i.exec(clean);
  if (arxiv) return `arxiv.org/abs/${arxiv[1]}`;
  return clean.toLowerCase();
}

function readKnown(): KnownUser[] {
  const parsed: unknown = JSON.parse(readFileSync(KNOWN_PATH, "utf8"));
  return list(parsed).map((entry, index) => {
    const status = STATUSES.find((s) => s === str(entry, "status"));
    const url = str(entry, "url");
    if (!status || !url) throw new Error(`${KNOWN_PATH}: entry ${index} needs a url and a status`);
    return {
      name: str(entry, "name"),
      url,
      kind: str(entry, "kind"),
      evidence_url: str(entry, "evidence_url"),
      status,
    };
  });
}

async function githubToken(): Promise<string> {
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (fromEnv) return fromEnv;
  const result = await Bun.$`gh auth token`.quiet().nothrow();
  return result.exitCode === 0 ? result.text().trim() : "";
}

async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const res = await fetch(url, { headers: { "User-Agent": USER_AGENT, ...headers } });
    if (res.ok) {
      const body: unknown = await res.json();
      return body;
    }
    const limited =
      res.status === 429 ||
      (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0");
    const secondary = res.status === 403 && /secondary rate limit/i.test(await res.clone().text());
    if (!limited && !secondary) {
      log(`  ${res.status} ${url}`);
      return null;
    }
    const retryAfter = Number(res.headers.get("retry-after"));
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    const waitSeconds =
      retryAfter > 0
        ? retryAfter
        : reset > 0
          ? Math.max(1, reset - Date.now() / 1000)
          : 30 * attempt;
    const capped = Math.min(Math.ceil(waitSeconds) + 1, 120);
    log(`  rate limited by ${new URL(url).host}; waiting ${capped}s (attempt ${attempt})`);
    await sleep(capped * 1000);
  }
  log(`  giving up on ${url}`);
  return null;
}

class Collector {
  readonly candidates = new Map<string, Candidate>();

  add(key: string, base: Omit<Candidate, "key" | "hits">, hit: Hit): void {
    const existing = this.candidates.get(key);
    if (existing) {
      if (!existing.hits.some((h) => h.evidenceUrl === hit.evidenceUrl)) existing.hits.push(hit);
      return;
    }
    this.candidates.set(key, { key, ...base, hits: [hit] });
  }
}

class GitHub {
  private readonly repoCache = new Map<string, Json | null>();
  private lastSearch = 0;

  constructor(private readonly token: string) {}

  private headers(accept = "application/vnd.github+json"): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  private async search(
    kind: "code" | "issues" | "commits",
    q: string,
    page: number,
  ): Promise<unknown> {
    const gap = kind === "code" ? 7000 : this.token ? 2500 : 7000;
    const wait = this.lastSearch + gap - Date.now();
    if (wait > 0) await sleep(wait);
    this.lastSearch = Date.now();
    const url = `https://api.github.com/search/${kind}?q=${encodeURIComponent(q)}&per_page=100&page=${page}`;
    const accept =
      kind === "code" ? "application/vnd.github.text-match+json" : "application/vnd.github+json";
    return fetchJson(url, this.headers(accept));
  }

  async repo(fullName: string): Promise<Json | null> {
    const cached = this.repoCache.get(fullName);
    if (cached !== undefined) return cached;
    const body = await fetchJson(`https://api.github.com/repos/${fullName}`, this.headers());
    const repo = isRecord(body) ? body : null;
    this.repoCache.set(fullName, repo);
    return repo;
  }

  static allowed(fullName: string): boolean {
    const owner = fullName.split("/")[0]?.toLowerCase() ?? "";
    return owner !== "" && !EXCLUDED_OWNERS.has(owner);
  }

  async code(collector: Collector, pages: number): Promise<void> {
    if (!this.token) {
      log("GitHub code search needs a token (GITHUB_TOKEN or gh auth); skipping it.");
      return;
    }
    for (const q of GITHUB_CODE_QUERIES) {
      for (let page = 1; page <= pages; page++) {
        const body = await this.search("code", q, page);
        const items = list(body, "items");
        log(`github code ${q} p${page}: ${items.length}`);
        for (const item of items) {
          const repo = obj(item, "repository");
          const fullName = str(repo, "full_name");
          if (!GitHub.allowed(fullName) || bool(repo, "private") || bool(repo, "fork")) continue;
          const fragments = list(item, "text_matches").map((m) => str(m, "fragment"));
          collector.add(
            githubKey(fullName),
            { name: fullName, url: str(repo, "html_url"), kind: "github", stars: null },
            {
              source: "github-code",
              query: q,
              evidenceUrl: str(item, "html_url"),
              snippet: excerpt(fragments.join(" | ") || str(item, "path")),
            },
          );
        }
        if (items.length < 100) break;
      }
    }
  }

  async issues(collector: Collector, pages: number): Promise<void> {
    for (const q of GITHUB_ISSUE_QUERIES) {
      for (let page = 1; page <= pages; page++) {
        const body = await this.search("issues", q, page);
        const items = list(body, "items");
        log(`github issues ${q} p${page}: ${items.length}`);
        for (const item of items) {
          const fullName = str(item, "repository_url").replace("https://api.github.com/repos/", "");
          if (!GitHub.allowed(fullName)) continue;
          const kind =
            isRecord(item) && item.pull_request !== undefined ? "github-pr" : "github-issue";
          collector.add(
            githubKey(fullName),
            { name: fullName, url: `https://github.com/${fullName}`, kind: "github", stars: null },
            {
              source: kind,
              query: q,
              evidenceUrl: str(item, "html_url"),
              snippet: excerpt(`${str(item, "title")} — ${str(item, "body")}`),
            },
          );
        }
        if (items.length < 100) break;
      }
    }
  }

  async commits(collector: Collector, pages: number): Promise<void> {
    for (const q of GITHUB_COMMIT_QUERIES) {
      for (let page = 1; page <= pages; page++) {
        const body = await this.search("commits", q, page);
        const items = list(body, "items");
        log(`github commits ${q} p${page}: ${items.length}`);
        for (const item of items) {
          const repo = obj(item, "repository");
          const fullName = str(repo, "full_name");
          if (!GitHub.allowed(fullName) || bool(repo, "private") || bool(repo, "fork")) continue;
          const message = str(obj(item, "commit"), "message");
          if (!TERMS.test(message)) continue;
          collector.add(
            githubKey(fullName),
            { name: fullName, url: str(repo, "html_url"), kind: "github", stars: null },
            {
              source: "github-commit",
              query: q,
              evidenceUrl: str(item, "html_url"),
              snippet: excerpt(message),
            },
          );
        }
        if (items.length < 100) break;
      }
    }
  }

  async enrich(candidates: Candidate[]): Promise<Candidate[]> {
    const kept: Candidate[] = [];
    for (const candidate of candidates) {
      if (!candidate.key.startsWith("github.com/")) {
        kept.push(candidate);
        continue;
      }
      const repo = await this.repo(candidate.name);
      if (
        !repo ||
        bool(repo, "private") ||
        str(repo, "visibility") !== "public" ||
        bool(repo, "fork")
      ) {
        continue;
      }
      kept.push({ ...candidate, stars: num(repo, "stargazers_count") });
    }
    return kept;
  }
}

async function huggingFace(collector: Collector): Promise<void> {
  for (const q of HF_QUERIES) {
    const url = `https://huggingface.co/api/search/full-text?q=${encodeURIComponent(q)}&limit=50`;
    const hits = list(await fetchJson(url), "hits");
    log(`huggingface full-text ${q}: ${hits.length}`);
    for (const hit of hits) {
      const name = str(hit, "name");
      const owner = name.split("/")[0]?.toLowerCase() ?? "";
      if (!name || EXCLUDED_OWNERS.has(owner) || bool(hit, "isPrivate")) continue;
      const type = str(hit, "type");
      const prefix = type === "dataset" ? "datasets/" : type === "space" ? "spaces/" : "";
      const repoUrl = `https://huggingface.co/${prefix}${name}`;
      const content = list(obj(hit, "formatted"), "fileContent")
        .map((part) => str(part, "text"))
        .join("");
      collector.add(
        keyFor(repoUrl),
        { name, url: repoUrl, kind: `hf-${type}`, stars: num(hit, "likes") },
        {
          source: "huggingface",
          query: q,
          evidenceUrl: `${repoUrl}/blob/main/${str(hit, "fileName") || "README.md"}`,
          snippet: excerpt(content),
        },
      );
    }
    await sleep(1000);
  }
  const models = list(
    await fetchJson(
      "https://huggingface.co/api/models?filter=dataset:superdoc-dev/docx-corpus&limit=100",
    ),
  );
  log(`huggingface models trained on the dataset: ${models.length}`);
  for (const model of models) {
    const id = str(model, "id");
    if (!id) continue;
    const url = `https://huggingface.co/${id}`;
    collector.add(
      keyFor(url),
      { name: id, url, kind: "hf-model", stars: num(model, "likes") },
      {
        source: "huggingface",
        query: "dataset:superdoc-dev/docx-corpus",
        evidenceUrl: url,
        snippet: "model card lists the dataset",
      },
    );
  }
}

async function openAlex(collector: Collector): Promise<void> {
  for (const q of OPENALEX_QUERIES) {
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(q)}&per-page=50`;
    const works = list(await fetchJson(url), "results");
    log(`openalex ${q}: ${works.length}`);
    for (const work of works) {
      const doi = str(work, "doi");
      const landing = str(obj(work, "primary_location"), "landing_page_url");
      const arxiv = /arxiv\.(\d{4}\.\d{4,5})/i.exec(doi);
      const workUrl = arxiv
        ? `https://arxiv.org/abs/${arxiv[1]}`
        : landing || doi || str(work, "id");
      collector.add(
        keyFor(workUrl),
        {
          name: str(work, "title"),
          url: workUrl,
          kind: "paper",
          stars: num(work, "cited_by_count"),
        },
        {
          source: "openalex",
          query: q,
          evidenceUrl: str(work, "id"),
          snippet: `${str(work, "publication_date")} title/abstract/full text matches "${q}"`,
        },
      );
    }
    await sleep(1000);
  }
}

async function hackerNews(collector: Collector): Promise<void> {
  for (const q of HN_QUERIES) {
    const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&typoTolerance=false&hitsPerPage=50`;
    const hits = list(await fetchJson(url), "hits");
    let kept = 0;
    for (const hit of hits) {
      const text = [
        str(hit, "title"),
        str(hit, "url"),
        str(hit, "story_text"),
        str(hit, "comment_text"),
      ]
        .join(" ")
        .replace(/<[^>]+>/g, " ");
      if (!TERMS.test(text)) continue;
      kept++;
      const itemUrl = `https://news.ycombinator.com/item?id=${str(hit, "objectID")}`;
      collector.add(
        keyFor(itemUrl),
        {
          name: str(hit, "title") || `HN comment by ${str(hit, "author")}`,
          url: itemUrl,
          kind: "hn",
          stars: num(hit, "points"),
        },
        { source: "hackernews", query: q, evidenceUrl: itemUrl, snippet: excerpt(text) },
      );
    }
    log(`hacker news ${q}: ${kept} of ${hits.length}`);
    await sleep(1000);
  }
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

function markdown(candidates: Candidate[]): string {
  if (candidates.length === 0) return "No new candidates.\n";
  const rows = candidates.map((c) => {
    const first = c.hits[0];
    const sources = [...new Set(c.hits.map((h) => h.source))].join(", ");
    return `| [${cell(c.name)}](${c.url}) | ${c.kind} | ${c.stars ?? ""} | ${sources} (${c.hits.length}) | [evidence](${first?.evidenceUrl ?? c.url}) | ${cell(first?.snippet ?? "")} |`;
  });
  return [
    `${candidates.length} new candidate(s). Check each, then add it to scripts/data/corpus-users.json with a status.`,
    "",
    "| Candidate | Kind | Stars/likes | Sources (hits) | Evidence | Snippet |",
    "| --- | --- | ---: | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const asJson = args.has("--json");
  const pagesArg = process.argv.find((a) => a.startsWith("--pages="));
  const pages = Math.max(1, Number(pagesArg?.split("=")[1] ?? "2") || 2);

  const known = readKnown();
  const knownKeys = new Set(known.map((k) => keyFor(k.url)));
  const collector = new Collector();
  const github = new GitHub(await githubToken());

  await github.code(collector, pages);
  await github.issues(collector, pages);
  await github.commits(collector, pages);
  await huggingFace(collector);
  await openAlex(collector);
  await hackerNews(collector);

  const fresh = [...collector.candidates.values()].filter((c) => !knownKeys.has(c.key));
  const verified = await github.enrich(fresh);
  verified.sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1) || b.hits.length - a.hits.length);

  log(
    `${collector.candidates.size} candidates found, ${verified.length} new after the known list and privacy checks.`,
  );
  process.stdout.write(asJson ? `${JSON.stringify(verified, null, 2)}\n` : markdown(verified));
}

if (import.meta.main) await main();
