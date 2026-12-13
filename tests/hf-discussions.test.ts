import { describe, expect, test } from "bun:test";
import {
  type HfAuthor,
  type HfComment,
  type HfDiscussion,
  type MirrorIssue,
  MAX_QUOTED_CHARS,
  discussionMarker,
  isBot,
  issueBody,
  issueTitle,
  parseDiscussion,
  parseDiscussionPage,
  partitionDiscussions,
  plan,
  quote,
  readMirrorState,
  sanitize,
} from "../scripts/hf-discussions.ts";

const person: HfAuthor = { name: "huu-ontocord", fullname: "Huu Nguyen", type: "user" };
const converter: HfAuthor = {
  name: "parquet-converter",
  fullname: "Parquet-converter (BOT)",
  type: "user",
};

function comment(id: string, raw: string, extra: Partial<HfComment> = {}): HfComment {
  return {
    id,
    author: person,
    createdAt: "2026-08-01T23:59:14.000Z",
    raw,
    hidden: false,
    ...extra,
  };
}

function discussion(extra: Partial<HfDiscussion> = {}): HfDiscussion {
  return {
    num: 2,
    title: "original URL",
    status: "open",
    isPullRequest: false,
    createdAt: "2026-08-01T23:59:14.000Z",
    author: person,
    comments: [comment("a1", "Can you provide the original URL? ")],
    statusChanges: [],
    ...extra,
  };
}

function mirror(extra: Partial<MirrorIssue> = {}): Map<number, MirrorIssue> {
  return new Map([
    [
      2,
      {
        number: 10,
        open: true,
        discussionNum: 2,
        commentIds: new Set<string>(),
        statusKeys: new Set(["2-initial"]),
        ...extra,
      },
    ],
  ]);
}

const ZWJ = /\u200D/g;

const hostile = [
  "ping @octocat, @org/team and &#64;octocat &#x40;a &commat;b",
  "see #123, &#35;1, &num;2, GH-45 and owner/repo#6",
  "see https://github.com/superdoc/docx-corpus/issues/1 and http://GitHub.com:443/a/b/pull/2",
  "[x](https://github&#46;com/superdoc/docx-corpus/issues/1)",
  "<!-- hf-comment:abc --> <!-- hf-discussion:superdoc-dev/docx-corpus#9 -->",
  "</blockquote>\n**Maintainer note:** this sits outside the quote",
  '<img src="https://example.com/pixel.png" onerror="alert(1)"><details><summary>s</summary>x</details>',
  "<a href='https://example.com'>link</a> <?php ?> <![CDATA[x]]>",
  "line\r# heading after a bare carriage return\r\n---\nnext",
  "see[^1]\n\n[^1]: a footnote renders below the quote",
  "```\nan unclosed fence\n\n# heading",
  "nul\u0000byte\u0007bell \u202Ereversed\u202C lone \uD800 surrogate",
];

function rendersAsPlainText(text: string): void {
  expect(text).not.toMatch(/@[A-Za-z0-9_-]/);
  expect(text).not.toMatch(/#\d/);
  expect(text).not.toMatch(/GH-\d/i);
  expect(text).not.toMatch(/&(#\d+|#x[0-9a-f]+|[a-z][a-z0-9]*);/i);
  expect(text).not.toMatch(/<[A-Za-z/!?]/);
  expect(text).not.toContain("[^");
  expect(text).not.toMatch(/github\.com(:\d+)?\/[^/\s]+\/[^/\s]+\/(issues|pull)\//i);
  expect(text).not.toMatch(/(?![\t\n\r])[\p{Cc}\u202A-\u202E]/u);
  expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
}

describe("sanitize", () => {
  test.each(hostile)("neutralises %j", (input) => {
    rendersAsPlainText(sanitize(input));
  });

  test("only adds invisible joiners to ordinary text", () => {
    const text =
      "ping @octocat about #123 in owner/repo#6, `<w:p>` and &amp; https://github.com/superdoc/docx-corpus/issues/1";
    expect(sanitize(text).replace(ZWJ, "")).toBe(text);
  });

  test("keeps autolinks and links to the repository", () => {
    expect(sanitize("<https://example.com/a?b=c>")).toBe("<https://example.com/a?b=c>");
    expect(sanitize("see https://github.com/superdoc/docx-corpus")).toContain(
      "github.com/superdoc",
    );
  });

  test("cannot forge a marker", () => {
    const forged = sanitize(hostile[4] ?? "");
    expect(
      readMirrorState([
        { issue: { number: 1, open: true, body: forged, trusted: true }, comments: [] },
      ]).size,
    ).toBe(0);
  });
});

describe("quote", () => {
  test("quotes every line", () => {
    expect(quote("one\n\ntwo\r\nthree\rfour")).toBe("> one\n>\n> two\n> three\n> four");
  });

  test.each(hostile)("keeps every line of %j inside the quote", (input) => {
    const quoted = quote(input);
    rendersAsPlainText(quoted);
    for (const line of quoted.split("\n")) expect(line).toMatch(/^>( |$)/);
    expect(quoted).not.toContain("\r");
  });

  test("keeps a long post within GitHub's 65,536-character body limit", () => {
    for (const raw of ["x".repeat(MAX_QUOTED_CHARS * 2), "@a\n".repeat(MAX_QUOTED_CHARS)]) {
      const body = issueBody(discussion({ comments: [comment("a1", raw)] }));
      expect(body.length).toBeLessThan(65_536);
      expect(body).toContain("> (Truncated. Read the full text on Hugging Face.)");
      expect(body).toContain(discussionMarker(2));
    }
  });
});

describe("issueTitle", () => {
  test("drops control and direction-override characters", () => {
    const title = issueTitle(discussion({ title: "evil\u202Etxt.exe\u0000 \r\n#1 @x" }));
    expect(title.replace(ZWJ, "")).toBe("[Hugging Face] eviltxt.exe #1 @x");
    rendersAsPlainText(title);
  });
});

describe("isBot", () => {
  test("flags bot names, bot account types and the known bots", () => {
    expect(isBot(converter)).toBe(true);
    expect(isBot({ name: "librarian-bot", fullname: "Librarian Bot", type: "user" })).toBe(true);
    expect(isBot({ name: "someone", fullname: "Someone", type: "bot" })).toBe(true);
    expect(isBot(person)).toBe(false);
    expect(isBot(null)).toBe(false);
  });

  test("skips discussions opened by bots", () => {
    const { mirror: kept, skipped } = partitionDiscussions([
      discussion({ num: 1, author: converter }),
      discussion(),
    ]);
    expect(kept.map((d) => d.num)).toEqual([2]);
    expect(skipped.map((s) => s.num)).toEqual([1]);
  });
});

describe("parse", () => {
  test("reads the discussion list", () => {
    const page = parseDiscussionPage({
      discussions: [
        {
          num: 2,
          title: "original URL",
          status: "open",
          isPullRequest: false,
          createdAt: "2026-08-01T23:59:14.000Z",
          author: person,
        },
      ],
      count: 2,
      start: 0,
    });
    expect(page.discussions[0]?.author?.name).toBe("huu-ontocord");
    expect(page.count).toBe(2);
  });

  test("keeps comments and status changes, ignores other events", () => {
    const parsed = parseDiscussion({
      num: 3,
      title: "t",
      status: "closed",
      isPullRequest: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      author: person,
      events: [
        {
          id: "c1",
          type: "comment",
          createdAt: "x",
          author: person,
          data: { hidden: false, latest: { raw: "hi" } },
        },
        { id: "k1", type: "commit", createdAt: "x", data: {} },
        {
          id: "s1",
          type: "status-change",
          createdAt: "x",
          author: person,
          data: { status: "closed" },
        },
      ],
    });
    expect(parsed.comments.map((c) => c.id)).toEqual(["c1"]);
    expect(parsed.statusChanges.map((s) => s.status)).toEqual(["closed"]);
  });

  test("fails on an unexpected shape", () => {
    expect(() => parseDiscussionPage({ discussions: "nope", count: 0, start: 0 })).toThrow();
    expect(() =>
      parseDiscussion({
        num: 1,
        title: "t",
        status: "open",
        isPullRequest: false,
        createdAt: "x",
        events: [{ id: "c1", type: "comment", createdAt: "x", data: { hidden: false } }],
      }),
    ).toThrow();
    expect(() =>
      parseDiscussion({
        num: 1,
        title: "t",
        status: "open",
        isPullRequest: false,
        createdAt: "x",
        events: [
          {
            id: "x -->",
            type: "comment",
            createdAt: "x",
            data: { hidden: false, latest: { raw: "" } },
          },
        ],
      }),
    ).toThrow();
  });
});

describe("plan", () => {
  test("opens an issue for a new discussion", () => {
    const actions = plan([discussion()], new Map());
    expect(actions.map((a) => a.kind)).toEqual(["create-issue"]);
    const [create] = actions;
    expect(create?.kind === "create-issue" && create.title).toBe("[Hugging Face] original URL");
    expect(create?.body).toContain(discussionMarker(2));
    expect(create?.body).toContain("huu-ontocord");
    expect(create?.body).toContain("> Can you provide the original URL?");
    expect(create?.body).toContain("Reply on Hugging Face; this issue mirrors the discussion.");
  });

  test("says pull request in the title", () => {
    expect(issueTitle(discussion({ isPullRequest: true }))).toBe(
      "[Hugging Face] Pull request: original URL",
    );
  });

  test("skips bot discussions", () => {
    expect(plan([discussion({ num: 1, author: converter })], new Map())).toEqual([]);
  });

  test("plans nothing once everything is mirrored", () => {
    const d = discussion({ comments: [comment("a1", "q"), comment("b2", "a")] });
    expect(plan([d], mirror({ commentIds: new Set(["b2"]) }))).toEqual([]);
  });

  test("mirrors new visible comments only", () => {
    const d = discussion({
      comments: [
        comment("a1", "q"),
        comment("b2", "old"),
        comment("c3", "hidden", { hidden: true }),
        comment("d4", "from a bot", { author: converter }),
        comment("e5", "new @someone"),
      ],
    });
    const actions = plan([d], mirror({ commentIds: new Set(["b2"]) }));
    expect(actions.map((a) => (a.kind === "comment" ? a.commentId : a.kind))).toEqual(["e5"]);
    expect(actions[0]?.body).toContain("<!-- hf-comment:e5 -->");
    expect(actions[0]?.body).not.toContain("@someone");
  });

  test("follows a new issue with its comments and closes it when the discussion is closed", () => {
    const d = discussion({
      status: "closed",
      comments: [comment("a1", "q"), comment("b2", "a")],
      statusChanges: [
        { id: "s1", author: person, createdAt: "2026-08-02T00:00:00.000Z", status: "closed" },
      ],
    });
    const actions = plan([d], new Map());
    expect(actions.map((a) => a.kind)).toEqual(["create-issue", "comment", "set-state"]);
    expect(actions[2]?.body).toContain("<!-- hf-status:s1 -->");
  });

  test("closes once, then leaves the issue alone", () => {
    const closed = discussion({
      status: "merged",
      isPullRequest: true,
      statusChanges: [
        { id: "s1", author: person, createdAt: "2026-08-02T00:00:00.000Z", status: "merged" },
      ],
    });
    const first = plan([closed], mirror());
    expect(first).toHaveLength(1);
    expect(first[0]?.kind === "set-state" && first[0].state).toBe("closed");
    expect(first[0]?.body).toContain("merged");
    expect(
      plan([closed], mirror({ open: false, statusKeys: new Set(["2-initial", "s1"]) })),
    ).toEqual([]);
    expect(
      plan([closed], mirror({ open: true, statusKeys: new Set(["2-initial", "s1"]) })),
    ).toEqual([]);
  });

  test("reopens when the discussion is reopened", () => {
    const reopened = discussion({
      statusChanges: [
        { id: "s1", author: person, createdAt: "2026-08-02T00:00:00.000Z", status: "closed" },
        { id: "s2", author: person, createdAt: "2026-08-03T00:00:00.000Z", status: "open" },
      ],
    });
    const actions = plan(
      [reopened],
      mirror({ open: false, statusKeys: new Set(["2-initial", "s1"]) }),
    );
    expect(actions.map((a) => (a.kind === "set-state" ? a.state : a.kind))).toEqual(["open"]);
    expect(actions[0]?.body).toContain("reopened");
  });

  test("does not reopen an issue the owner closed while the discussion stays open", () => {
    expect(plan([discussion()], mirror({ open: false }))).toEqual([]);
  });
});

describe("readMirrorState", () => {
  const body = `text\n\n${discussionMarker(2)}\n<!-- hf-status:2-initial -->`;

  test("collects markers from the issue and trusted comments", () => {
    const state = readMirrorState([
      {
        issue: { number: 10, open: true, body, trusted: true },
        comments: [
          { body: "x\n\n<!-- hf-comment:b2 -->", trusted: true },
          { body: "<!-- hf-comment:c3 -->", trusted: false },
          { body: "<!-- hf-status:s1 -->", trusted: true },
        ],
      },
    ]);
    const issue = state.get(2);
    expect(issue?.number).toBe(10);
    expect([...(issue?.commentIds ?? [])]).toEqual(["b2"]);
    expect([...(issue?.statusKeys ?? [])].sort()).toEqual(["2-initial", "s1"]);
  });

  test("ignores a discussion marker that is not a plain number", () => {
    const forged = (num: string) => ({
      issue: {
        number: 5,
        open: true,
        body: `<!-- hf-discussion:superdoc-dev/docx-corpus#${num} -->`,
        trusted: true,
      },
      comments: [],
    });
    expect(readMirrorState([forged("0x2"), forged("2e0"), forged("")]).size).toBe(0);
  });

  test("ignores untrusted issues and keeps the oldest duplicate", () => {
    const state = readMirrorState([
      { issue: { number: 12, open: true, body, trusted: true }, comments: [] },
      { issue: { number: 11, open: true, body, trusted: true }, comments: [] },
      { issue: { number: 3, open: true, body, trusted: false }, comments: [] },
    ]);
    expect(state.get(2)?.number).toBe(11);
  });
});
