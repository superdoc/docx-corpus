export const HF_REPO = "superdoc-dev/docx-corpus";
export const HF_DISCUSSIONS_URL = `https://huggingface.co/datasets/${HF_REPO}/discussions`;
export const MIRROR_LABEL = "hugging-face";
export const MAX_QUOTED_CHARS = 60_000;
export const MAX_TITLE_CHARS = 256;

const KNOWN_BOTS = new Set(["parquet-converter", "librarian-bot", "sfconvertbot"]);
const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const ACTIONS_BOT_LOGIN = "github-actions[bot]";
const ZWJ = "‍";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const SAFE_USERNAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const MARKER = /<!-- hf-(discussion|comment|status):(\S+) -->/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const INVISIBLE_CONTROLS = /(?![\t\n\r])[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

export type HfAuthor = { name: string; fullname: string; type: string };

export type HfDiscussionSummary = {
  num: number;
  title: string;
  status: string;
  isPullRequest: boolean;
  createdAt: string;
  author: HfAuthor | null;
};

export type HfComment = {
  id: string;
  author: HfAuthor | null;
  createdAt: string;
  raw: string;
  hidden: boolean;
};

export type HfStatusChange = {
  id: string;
  author: HfAuthor | null;
  createdAt: string;
  status: string;
};

export type HfDiscussion = HfDiscussionSummary & {
  comments: HfComment[];
  statusChanges: HfStatusChange[];
};

export type HfPage = { discussions: HfDiscussionSummary[]; count: number; start: number };

export type MirrorIssue = {
  number: number;
  open: boolean;
  discussionNum: number;
  commentIds: Set<string>;
  statusKeys: Set<string>;
};

export type GithubIssue = { number: number; open: boolean; body: string; trusted: boolean };
export type GithubComment = { body: string; trusted: boolean };

export type Action =
  | { kind: "create-issue"; discussionNum: number; title: string; body: string }
  | { kind: "comment"; discussionNum: number; commentId: string; body: string }
  | {
      kind: "set-state";
      discussionNum: number;
      state: "open" | "closed";
      statusKey: string;
      body: string;
    };

export type Skipped = { num: number; reason: string };

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function field(value: Json, key: string, where: string): unknown {
  if (!(key in value)) throw new Error(`Hugging Face response is missing ${where}.${key}`);
  return value[key];
}

function stringField(value: Json, key: string, where: string): string {
  const child = field(value, key, where);
  if (typeof child !== "string") throw new Error(`Expected ${where}.${key} to be a string`);
  return child;
}

function numberField(value: Json, key: string, where: string): number {
  const child = field(value, key, where);
  if (typeof child !== "number" || !Number.isInteger(child))
    throw new Error(`Expected ${where}.${key} to be an integer`);
  return child;
}

function booleanField(value: Json, key: string, where: string): boolean {
  const child = field(value, key, where);
  if (typeof child !== "boolean") throw new Error(`Expected ${where}.${key} to be a boolean`);
  return child;
}

function recordField(value: Json, key: string, where: string): Json {
  const child = field(value, key, where);
  if (!isRecord(child)) throw new Error(`Expected ${where}.${key} to be an object`);
  return child;
}

function arrayField(value: Json, key: string, where: string): unknown[] {
  const child = field(value, key, where);
  if (!Array.isArray(child)) throw new Error(`Expected ${where}.${key} to be an array`);
  return child;
}

function requireRecord(value: unknown, where: string): Json {
  if (!isRecord(value)) throw new Error(`Expected ${where} to be an object`);
  return value;
}

function safeId(value: string, where: string): string {
  if (!SAFE_ID.test(value)) throw new Error(`Unexpected id in ${where}: ${JSON.stringify(value)}`);
  return value;
}

function parseAuthor(value: unknown): HfAuthor | null {
  if (!isRecord(value)) return null;
  const name = value.name;
  if (typeof name !== "string") return null;
  const fullname = typeof value.fullname === "string" ? value.fullname : "";
  const type = typeof value.type === "string" ? value.type : "";
  return { name, fullname, type };
}

function parseSummary(value: unknown, where: string): HfDiscussionSummary {
  const record = requireRecord(value, where);
  return {
    num: numberField(record, "num", where),
    title: stringField(record, "title", where),
    status: stringField(record, "status", where),
    isPullRequest: booleanField(record, "isPullRequest", where),
    createdAt: stringField(record, "createdAt", where),
    author: parseAuthor(record.author),
  };
}

export function parseDiscussionPage(value: unknown): HfPage {
  const record = requireRecord(value, "discussion list");
  const discussions = arrayField(record, "discussions", "list").map((item, index) =>
    parseSummary(item, `list.discussions[${index}]`),
  );
  return {
    discussions,
    count: numberField(record, "count", "list"),
    start: numberField(record, "start", "list"),
  };
}

export function parseDiscussion(value: unknown): HfDiscussion {
  const record = requireRecord(value, "discussion");
  const summary = parseSummary(record, "discussion");
  const where = `discussion ${summary.num}`;
  const comments: HfComment[] = [];
  const statusChanges: HfStatusChange[] = [];
  arrayField(record, "events", where).forEach((item, index) => {
    const at = `${where}.events[${index}]`;
    const event = requireRecord(item, at);
    const type = stringField(event, "type", at);
    if (type !== "comment" && type !== "status-change") return;
    const id = safeId(stringField(event, "id", at), at);
    const author = parseAuthor(event.author);
    const createdAt = stringField(event, "createdAt", at);
    const data = recordField(event, "data", at);
    if (type === "comment") {
      const latest = recordField(data, "latest", `${at}.data`);
      comments.push({
        id,
        author,
        createdAt,
        raw: stringField(latest, "raw", `${at}.data.latest`),
        hidden: booleanField(data, "hidden", `${at}.data`),
      });
    } else {
      statusChanges.push({
        id,
        author,
        createdAt,
        status: stringField(data, "status", `${at}.data`),
      });
    }
  });
  return { ...summary, comments, statusChanges };
}

export function isBot(author: HfAuthor | null): boolean {
  if (author === null) return false;
  if (author.type !== "" && author.type !== "user" && author.type !== "org") return true;
  if (/\(bot\)\s*$/i.test(author.fullname)) return true;
  return KNOWN_BOTS.has(author.name.toLowerCase());
}

export function partitionDiscussions(summaries: HfDiscussionSummary[]): {
  mirror: HfDiscussionSummary[];
  skipped: Skipped[];
} {
  const mirror: HfDiscussionSummary[] = [];
  const skipped: Skipped[] = [];
  for (const summary of summaries) {
    if (isBot(summary.author))
      skipped.push({ num: summary.num, reason: `opened by bot ${summary.author?.name ?? ""}` });
    else mirror.push(summary);
  }
  return { mirror, skipped };
}

export function isClosedStatus(status: string): boolean {
  return status === "closed" || status === "merged";
}

export function sanitize(text: string): string {
  return text
    .replace(LONE_SURROGATE, "\uFFFD")
    .replace(INVISIBLE_CONTROLS, "")
    .replace(/&(?=#\d+;|#x[0-9a-f]+;|[a-z][a-z0-9]*;)/gi, `&${ZWJ}`)
    .replace(/<(?=[A-Za-z/!?])(?![A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>)/g, `<${ZWJ}`)
    .replace(/\[(?=\^)/g, `[${ZWJ}`)
    .replace(/@(?=[A-Za-z0-9_-])/g, `@${ZWJ}`)
    .replace(/#(?=\d)/g, `#${ZWJ}`)
    .replace(/\b(GH)-(?=\d)/gi, `$1${ZWJ}-`)
    .replace(
      /github\.com(?=(?::\d+)?\/[^\s/]+\/[^\s/]+\/(?:issues|pull|discussions)\/\d)/gi,
      `github${ZWJ}.com`,
    );
}

export function truncate(text: string, max: number, suffix: string): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, Math.max(0, max - suffix.length));
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}${suffix}`;
}

export function quote(text: string): string {
  const safe = sanitize(text).trim();
  if (safe === "") return "> (No text.)";
  const quoted = safe
    .split(/\r\n|\r|\n/)
    .map((line) => (line === "" ? ">" : `> ${line}`))
    .join("\n");
  if (quoted.length <= MAX_QUOTED_CHARS) return quoted;
  return `${truncate(quoted, MAX_QUOTED_CHARS, "").trimEnd()}\n>\n> (Truncated. Read the full text on Hugging Face.)`;
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "an unknown date";
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function userLink(author: HfAuthor | null): string {
  if (author === null || !SAFE_USERNAME.test(author.name)) return "An unknown account";
  return `[${author.name}](https://huggingface.co/${author.name})`;
}

export function discussionUrl(num: number): string {
  return `${HF_DISCUSSIONS_URL}/${num}`;
}

export function discussionMarker(num: number): string {
  return `<!-- hf-discussion:${HF_REPO}#${num} -->`;
}

function commentMarker(id: string): string {
  return `<!-- hf-comment:${id} -->`;
}

function statusMarker(key: string): string {
  return `<!-- hf-status:${key} -->`;
}

export function issueTitle(discussion: HfDiscussionSummary): string {
  const title = sanitize(discussion.title.replace(/\s+/g, " ").trim()) || "Untitled";
  const kind = discussion.isPullRequest ? "Pull request: " : "";
  return truncate(`[Hugging Face] ${kind}${title}`, MAX_TITLE_CHARS, "…");
}

export function statusKey(discussion: HfDiscussion): string {
  const latest = discussion.statusChanges.at(-1);
  return latest === undefined ? `${discussion.num}-initial` : latest.id;
}

export function issueBody(discussion: HfDiscussion): string {
  const opening = discussion.comments[0];
  const what = discussion.isPullRequest ? "a pull request" : "a discussion";
  const text =
    opening === undefined || opening.hidden
      ? "> (The opening post is hidden on Hugging Face.)"
      : quote(opening.raw);
  const markers = [discussionMarker(discussion.num)];
  if (!isClosedStatus(discussion.status)) markers.push(statusMarker(statusKey(discussion)));
  return [
    `${userLink(discussion.author)} opened [${what}](${discussionUrl(discussion.num)}) on the Hugging Face dataset on ${formatDate(discussion.createdAt)}:`,
    text,
    "---",
    "Reply on Hugging Face; this issue mirrors the discussion.",
    markers.join("\n"),
  ].join("\n\n");
}

export function commentBody(discussionNum: number, comment: HfComment): string {
  return [
    `${userLink(comment.author)} [commented on Hugging Face](${discussionUrl(discussionNum)}#${comment.id}) on ${formatDate(comment.createdAt)}:`,
    quote(comment.raw),
    commentMarker(comment.id),
  ].join("\n\n");
}

export function statusBody(discussion: HfDiscussion): string {
  const latest = discussion.statusChanges.at(-1);
  const status = latest?.status ?? discussion.status;
  const verb = status === "merged" ? "merged" : isClosedStatus(status) ? "closed" : "reopened";
  const what = discussion.isPullRequest ? "pull request" : "discussion";
  const by = latest === undefined ? "" : ` by ${userLink(latest.author)}`;
  const when = latest === undefined ? "" : ` on ${formatDate(latest.createdAt)}`;
  return [
    `The [${what}](${discussionUrl(discussion.num)}) was ${verb} on Hugging Face${by}${when}.`,
    statusMarker(statusKey(discussion)),
  ].join("\n\n");
}

export function isTrustedAuthor(login: string, association: string): boolean {
  return login === ACTIONS_BOT_LOGIN || TRUSTED_ASSOCIATIONS.has(association);
}

function markersIn(text: string): { kind: string; value: string }[] {
  return Array.from(text.matchAll(MARKER), (match) => ({
    kind: match[1] ?? "",
    value: match[2] ?? "",
  }));
}

export function readMirrorState(
  issues: { issue: GithubIssue; comments: GithubComment[] }[],
): Map<number, MirrorIssue> {
  const byDiscussion = new Map<number, MirrorIssue>();
  const prefix = `${HF_REPO}#`;
  const sorted = [...issues].sort((a, b) => a.issue.number - b.issue.number);
  for (const { issue, comments } of sorted) {
    if (!issue.trusted) continue;
    const bodyMarkers = markersIn(issue.body);
    const discussion = bodyMarkers.find(
      (m) => m.kind === "discussion" && m.value.startsWith(prefix),
    );
    if (discussion === undefined) continue;
    const digits = discussion.value.slice(prefix.length);
    if (!/^\d+$/.test(digits)) continue;
    const num = Number(digits);
    const mirror = byDiscussion.get(num) ?? {
      number: issue.number,
      open: issue.open,
      discussionNum: num,
      commentIds: new Set<string>(),
      statusKeys: new Set<string>(),
    };
    const trustedMarkers = [
      ...bodyMarkers,
      ...comments.filter((c) => c.trusted).flatMap((c) => markersIn(c.body)),
    ];
    for (const marker of trustedMarkers) {
      if (marker.kind === "comment") mirror.commentIds.add(marker.value);
      if (marker.kind === "status") mirror.statusKeys.add(marker.value);
    }
    byDiscussion.set(num, mirror);
  }
  return byDiscussion;
}

function statusAction(discussion: HfDiscussion, open: boolean, known: Set<string>): Action | null {
  const key = statusKey(discussion);
  if (known.has(key)) return null;
  const wantOpen = !isClosedStatus(discussion.status);
  if (wantOpen === open) return null;
  return {
    kind: "set-state",
    discussionNum: discussion.num,
    state: wantOpen ? "open" : "closed",
    statusKey: key,
    body: statusBody(discussion),
  };
}

export function plan(discussions: HfDiscussion[], mirrors: Map<number, MirrorIssue>): Action[] {
  const actions: Action[] = [];
  const ordered = [...discussions].sort((a, b) => a.num - b.num);
  for (const discussion of ordered) {
    if (isBot(discussion.author)) continue;
    const existing = mirrors.get(discussion.num);
    if (existing === undefined)
      actions.push({
        kind: "create-issue",
        discussionNum: discussion.num,
        title: issueTitle(discussion),
        body: issueBody(discussion),
      });
    const mirrored = existing?.commentIds ?? new Set<string>();
    for (const comment of discussion.comments.slice(1)) {
      if (comment.hidden || isBot(comment.author) || mirrored.has(comment.id)) continue;
      actions.push({
        kind: "comment",
        discussionNum: discussion.num,
        commentId: comment.id,
        body: commentBody(discussion.num, comment),
      });
    }
    const status =
      existing === undefined
        ? statusAction(discussion, true, new Set())
        : statusAction(discussion, existing.open, existing.statusKeys);
    if (status !== null) actions.push(status);
  }
  return actions;
}
