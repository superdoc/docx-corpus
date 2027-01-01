import { describe, expect, test } from "bun:test";
import {
  type HfAuthor,
  type HfComment,
  type HfDiscussion,
  type MirrorIssue,
  discussionMarker,
  isBot,
  issueTitle,
  parseDiscussion,
  parseDiscussionPage,
  partitionDiscussions,
  plan,
  readMirrorState,
} from "./hf-discussions";

const person: HfAuthor = { name: "huu-ontocord", fullname: "Huu Nguyen", type: "user" };
const converter: HfAuthor = {
  name: "parquet-converter",
  fullname: "Parquet-converter (BOT)",
  type: "user",
};

function comment(id: string, extra: Partial<HfComment> = {}): HfComment {
  return {
    id,
    author: person,
    createdAt: "2026-08-01T23:59:14.000Z",
    hidden: false,
    ...extra,
  };
}

function discussion(extra: Partial<HfDiscussion> = {}): HfDiscussion {
  return {
    num: 2,
    status: "open",
    isPullRequest: false,
    createdAt: "2026-08-01T23:59:14.000Z",
    author: person,
    comments: [comment("a1")],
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
        events: [{ id: "c1", type: "comment", createdAt: "x", data: {} }],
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
    expect(create?.kind === "create-issue" && create.title).toBe("[Hugging Face] Discussion 2");
    expect(create?.body).toContain(discussionMarker(2));
    expect(create?.body).toContain("huu-ontocord");
    expect(create?.body).toContain(
      "https://huggingface.co/datasets/superdoc-dev/docx-corpus/discussions/2",
    );
    expect(create?.body).toContain("Read it and reply on Hugging Face.");
  });

  test("copies no title or text from Hugging Face, which stays public here after it is edited or hidden there", () => {
    const author = { name: "someone", fullname: "Some One", type: "user" };
    const event = (id: string, raw: string) => ({
      id,
      type: "comment",
      createdAt: "2026-08-01T23:59:14.000Z",
      author,
      data: { hidden: false, latest: { raw } },
    });
    const parsed = parseDiscussion({
      num: 4,
      title: "Secret title",
      status: "open",
      isPullRequest: false,
      createdAt: "2026-08-01T23:59:14.000Z",
      author,
      events: [event("a1", "Secret opening post"), event("b2", "Secret reply")],
    });
    const actions = plan([parsed], new Map());
    expect(actions.map((a) => a.kind)).toEqual(["create-issue", "comment"]);
    expect(JSON.stringify(actions)).not.toContain("Secret");
  });

  test("says pull request in the title", () => {
    expect(issueTitle(discussion({ isPullRequest: true }))).toBe("[Hugging Face] Pull request 2");
  });

  test("skips bot discussions", () => {
    expect(plan([discussion({ num: 1, author: converter })], new Map())).toEqual([]);
  });

  test("plans nothing once everything is mirrored", () => {
    const d = discussion({ comments: [comment("a1"), comment("b2")] });
    expect(plan([d], mirror({ commentIds: new Set(["b2"]) }))).toEqual([]);
  });

  test("mirrors new visible comments only", () => {
    const d = discussion({
      comments: [
        comment("a1"),
        comment("b2"),
        comment("c3", { hidden: true }),
        comment("d4", { author: converter }),
        comment("e5"),
      ],
    });
    const actions = plan([d], mirror({ commentIds: new Set(["b2"]) }));
    expect(actions.map((a) => (a.kind === "comment" ? a.commentId : a.kind))).toEqual(["e5"]);
    expect(actions[0]?.body).toContain("<!-- hf-comment:e5 -->");
    expect(actions[0]?.body).toContain("/discussions/2#e5");
  });

  test("follows a new issue with its comments and closes it when the discussion is closed", () => {
    const d = discussion({
      status: "closed",
      comments: [comment("a1"), comment("b2")],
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
