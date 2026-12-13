import {
  type Action,
  type GithubComment,
  type GithubIssue,
  type HfDiscussion,
  type HfDiscussionSummary,
  HF_REPO,
  MIRROR_LABEL,
  parseDiscussion,
  parseDiscussionPage,
  partitionDiscussions,
  plan,
  readMirrorState,
  isTrustedAuthor,
} from "./hf-discussions";

const USER_AGENT = "docx-corpus-hf-discussions-sync (+https://github.com/superdoc/docx-corpus)";
const HF_API = `https://huggingface.co/api/datasets/${HF_REPO}/discussions`;
const GITHUB_API = process.env.GITHUB_API_URL ?? "https://api.github.com";
const MAX_PAGES = 200;
const MAX_ATTEMPTS = 4;
const MAX_RATE_LIMIT_WAIT_MS = 10 * 60 * 1000;
const WRITE_SPACING_MS = 1000;

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

function out(message: string): void {
  process.stdout.write(`${message}\n`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function hfJson(url: string): Promise<unknown> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
    });
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt >= MAX_ATTEMPTS)
      throw new Error(`Hugging Face ${res.status} for ${url}: ${(await res.text()).slice(0, 300)}`);
    const retryAfter = Number(res.headers.get("retry-after"));
    const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : attempt * 5000;
    if (wait > MAX_RATE_LIMIT_WAIT_MS)
      throw new Error(`Hugging Face ${res.status} for ${url}; asked to wait ${retryAfter}s`);
    await sleep(wait);
  }
}

async function fetchSummaries(): Promise<HfDiscussionSummary[]> {
  const all = new Map<number, HfDiscussionSummary>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const parsed = parseDiscussionPage(await hfJson(`${HF_API}?p=${page}`));
    for (const discussion of parsed.discussions) all.set(discussion.num, discussion);
    if (parsed.discussions.length === 0 || all.size >= parsed.count) return [...all.values()];
  }
  throw new Error(`Hugging Face listed more than ${MAX_PAGES} pages of discussions`);
}

async function fetchDiscussions(summaries: HfDiscussionSummary[]): Promise<HfDiscussion[]> {
  const discussions: HfDiscussion[] = [];
  for (const summary of summaries) {
    const discussion = parseDiscussion(await hfJson(`${HF_API}/${summary.num}`));
    if (discussion.num !== summary.num)
      throw new Error(`Asked Hugging Face for discussion ${summary.num}, got ${discussion.num}`);
    discussions.push(discussion);
  }
  return discussions;
}

class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

class GitHub {
  constructor(
    private readonly repo: string,
    private readonly token: string,
  ) {}

  private rateLimitWait(res: Response, body: string, attempt: number): number | null {
    const retryAfter = Number(res.headers.get("retry-after"));
    if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;
    if (res.headers.get("x-ratelimit-remaining") === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset"));
      if (Number.isFinite(reset)) return Math.max(0, reset * 1000 - Date.now()) + 1000;
    }
    if (res.status === 429 || /rate limit/i.test(body)) return attempt * 60_000;
    return null;
  }

  async request(method: string, path: string, body?: Json): Promise<Response> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": USER_AGENT,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (this.token !== "") headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const url = `${GITHUB_API}/repos/${this.repo}${path}`;
    for (let attempt = 1; ; attempt++) {
      const res = await fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.ok || res.status === 404) return res;
      const detail = await res.text();
      const limited = res.status === 429 || res.status === 403;
      const wait = limited
        ? this.rateLimitWait(res, detail, attempt)
        : res.status >= 500
          ? attempt * 5000
          : null;
      if (wait === null || attempt >= MAX_ATTEMPTS || wait > MAX_RATE_LIMIT_WAIT_MS)
        throw new GitHubError(
          res.status,
          `GitHub ${res.status} for ${method} ${path}: ${detail.slice(0, 300)}`,
        );
      log(`GitHub ${res.status} for ${method} ${path}; retrying in ${Math.ceil(wait / 1000)}s`);
      await sleep(wait);
    }
  }

  async json(method: string, path: string, body?: Json): Promise<unknown> {
    const res = await this.request(method, path, body);
    if (res.status === 404) throw new GitHubError(404, `GitHub 404 for ${method} ${path}`);
    return res.json();
  }

  async paginate(path: string): Promise<Json[]> {
    const items: Json[] = [];
    const joiner = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= MAX_PAGES; page++) {
      const data = await this.json("GET", `${path}${joiner}per_page=100&page=${page}`);
      if (!Array.isArray(data)) throw new Error(`Expected an array from GitHub for ${path}`);
      items.push(...data.filter(isRecord));
      if (data.length < 100) return items;
    }
    throw new Error(`GitHub returned more than ${MAX_PAGES} pages for ${path}`);
  }

  async labelExists(): Promise<boolean> {
    const res = await this.request("GET", `/labels/${MIRROR_LABEL}`);
    return res.status !== 404;
  }
}

function trusted(item: Json): boolean {
  const user = item.user;
  const login = isRecord(user) && typeof user.login === "string" ? user.login : "";
  const association = typeof item.author_association === "string" ? item.author_association : "";
  return isTrustedAuthor(login, association);
}

function text(item: Json, key: string): string {
  const value = item[key];
  return typeof value === "string" ? value : "";
}

async function readGithub(
  github: GitHub,
): Promise<{ issue: GithubIssue; comments: GithubComment[] }[]> {
  const raw = await github.paginate(`/issues?labels=${MIRROR_LABEL}&state=all`);
  const result: { issue: GithubIssue; comments: GithubComment[] }[] = [];
  for (const item of raw) {
    if ("pull_request" in item || typeof item.number !== "number") continue;
    const issue: GithubIssue = {
      number: item.number,
      open: item.state === "open",
      body: text(item, "body"),
      trusted: trusted(item),
    };
    if (!issue.trusted || !issue.body.includes("<!-- hf-discussion:")) continue;
    const comments = (await github.paginate(`/issues/${issue.number}/comments`)).map((c) => ({
      body: text(c, "body"),
      trusted: trusted(c),
    }));
    result.push({ issue, comments });
  }
  return result;
}

function describe(action: Action, issueNumbers: Map<number, number>): string {
  const target = issueNumbers.get(action.discussionNum);
  const issue = target === undefined ? "the new issue" : `issue ${target}`;
  switch (action.kind) {
    case "create-issue":
      return `Open an issue for Hugging Face discussion ${action.discussionNum}: ${action.title}`;
    case "comment":
      return `Comment on ${issue} with Hugging Face comment ${action.commentId}`;
    case "set-state":
      return `${action.state === "closed" ? "Close" : "Reopen"} ${issue} (Hugging Face discussion ${action.discussionNum})`;
  }
}

async function write(
  github: GitHub,
  action: Action,
  issueNumbers: Map<number, number>,
): Promise<void> {
  if (action.kind === "create-issue") {
    const created = await github.json("POST", "/issues", {
      title: action.title,
      body: action.body,
      labels: [MIRROR_LABEL],
    });
    if (!isRecord(created) || typeof created.number !== "number")
      throw new Error("GitHub did not return the new issue's number");
    issueNumbers.set(action.discussionNum, created.number);
    log(`Opened issue ${created.number}`);
    return;
  }
  const number = issueNumbers.get(action.discussionNum);
  if (number === undefined)
    throw new Error(`No issue for Hugging Face discussion ${action.discussionNum}`);
  await github.json("POST", `/issues/${number}/comments`, { body: action.body });
  if (action.kind === "set-state")
    await github.json("PATCH", `/issues/${number}`, {
      state: action.state,
      ...(action.state === "closed" ? { state_reason: "completed" } : {}),
    });
}

async function apply(
  github: GitHub,
  actions: Action[],
  issueNumbers: Map<number, number>,
  needsLabel: boolean,
): Promise<void> {
  if (needsLabel) {
    log(`Creating the ${MIRROR_LABEL} label`);
    await github.json("POST", "/labels", {
      name: MIRROR_LABEL,
      color: "ffd21e",
      description: "Mirrors a Hugging Face discussion on the dataset",
    });
  }
  const rejected = new Set<number>();
  for (const action of actions) {
    if (rejected.has(action.discussionNum)) continue;
    log(describe(action, issueNumbers));
    try {
      await write(github, action, issueNumbers);
    } catch (error) {
      if (!(error instanceof GitHubError) || error.status !== 422) throw error;
      rejected.add(action.discussionNum);
      log(`Skipping the rest of Hugging Face discussion ${action.discussionNum}: ${error.message}`);
    }
    await sleep(WRITE_SPACING_MS);
  }
  if (rejected.size > 0)
    throw new Error(
      `GitHub rejected writes for Hugging Face discussions ${[...rejected].join(", ")}`,
    );
}

async function main(): Promise<void> {
  const token = process.env.GITHUB_TOKEN ?? "";
  const dryRun = process.argv.includes("--dry-run") || token === "";
  const repo = process.env.GITHUB_REPOSITORY ?? "superdoc/docx-corpus";
  const github = new GitHub(repo, token);

  const summaries = await fetchSummaries();
  const { mirror, skipped } = partitionDiscussions(summaries);
  const discussions = await fetchDiscussions(mirror);
  log(`Hugging Face ${HF_REPO}: ${summaries.length} discussions, ${mirror.length} to mirror`);
  for (const skip of skipped) log(`Skipping Hugging Face discussion ${skip.num}: ${skip.reason}`);

  const existing = readMirrorState(await readGithub(github));
  const issueNumbers = new Map(
    [...existing].map(([num, mirrorIssue]) => [num, mirrorIssue.number]),
  );
  const actions = plan(discussions, existing);
  log(`GitHub ${repo}: ${existing.size} mirrored discussions, ${actions.length} planned actions`);

  const needsLabel =
    actions.some((a) => a.kind === "create-issue") && !(await github.labelExists());
  if (dryRun) {
    out(`Dry run${token === "" ? " (no GITHUB_TOKEN)" : ""}: nothing is written.`);
    if (needsLabel) out(`\n- Create the ${MIRROR_LABEL} label`);
    for (const action of actions) {
      out(`\n- ${describe(action, issueNumbers)}`);
      out(action.body.replace(/^/gm, "    "));
    }
    return;
  }
  await apply(github, actions, issueNumbers, needsLabel);
}

await main();
