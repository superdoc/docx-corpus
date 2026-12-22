const SITE = "https://docxcorp.us";
export const KEY_ANSWERS_HASH = "#answers";
export const KEY_ANSWERS_PARAM = "answers";

export const routes = {
  home: () => "/",
  browse: () => "/browse",
  dataset: () => "/dataset",
  classification: () => "/classification",
  quality: () => "/quality",
  download: () => "/download",
  keys: () => "/keys",
  keyAnswers: () => `/keys${KEY_ANSWERS_HASH}`,
  builtOn: () => "/built-on",
  story: () => "/story",
  privacy: () => "/privacy",
  terms: () => "/terms",
  typesIndex: () => "/types",
  type: (id: string) => `/types/${id}`,
  topicsIndex: () => "/topics",
  topic: (id: string) => `/topics/${id}`,
  examplesIndex: () => "/examples",
  example: (slug: string) => `/examples/${slug}`,
  exampleCsv: (slug: string) => `/examples/${slug}.csv`,
  examplesSitemap: () => "/sitemap-examples.xml",
} as const;

export function absoluteUrl(path: string): string {
  return `${SITE}${path}`;
}
