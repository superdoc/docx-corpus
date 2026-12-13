import type { BuiltOnProject } from "./corpus-users";

export const USED_BY_START = "<!-- used-by:start -->";
export const USED_BY_END = "<!-- used-by:end -->";
const BUILT_ON_URL = "https://docxcorp.us/built-on";

type Listed = Pick<BuiltOnProject, "title" | "url" | "summary">;

function sentence(summary: string): string {
  return summary.charAt(0).toLowerCase() + summary.slice(1);
}

export function renderUsedBy(featured: Listed[], total: number): string {
  const lines = featured.map((p) => `- [${p.title}](${p.url}): ${sentence(p.summary)}`);
  return [
    USED_BY_START,
    ...lines,
    "",
    `[See all ${total} projects built on the corpus](${BUILT_ON_URL}).`,
    USED_BY_END,
  ].join("\n");
}

export function withUsedBy(readme: string, block: string): string {
  const start = readme.indexOf(USED_BY_START);
  const end = readme.indexOf(USED_BY_END);
  if (start === -1 || end < start) {
    throw new Error(`README.md needs a ${USED_BY_START} … ${USED_BY_END} section`);
  }
  return readme.slice(0, start) + block + readme.slice(end + USED_BY_END.length);
}
