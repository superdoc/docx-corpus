export const SITE = "https://docxcorp.us";

export const routes = {
  home: () => "/",
  browse: () => "/browse",
  dataset: () => "/dataset",
  classification: () => "/classification",
  quality: () => "/quality",
  download: () => "/download",
  keys: () => "/keys",
  builtOn: () => "/built-on",
  privacy: () => "/privacy",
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
