const PUBLIC_ORIGIN = "https://docxcorp.us";

export const VISIBILITIES = ["public", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

export const PRIVATE_PREFIX = "private/";

export const documentKey = (id: string): string => `documents/${id}.docx`;
export const extractedTextKey = (id: string): string => `extracted/${id}.txt`;
export const extractedJsonKey = (id: string): string => `extracted/${id}.json`;

export interface DocumentKeys {
  document: string;
  text: string;
  json: string;
}

export function documentKeys(id: string, visibility: Visibility): DocumentKeys {
  const prefix = visibility === "private" ? PRIVATE_PREFIX : "";
  return {
    document: `${prefix}${documentKey(id)}`,
    text: `${prefix}${extractedTextKey(id)}`,
    json: `${prefix}${extractedJsonKey(id)}`,
  };
}

export const everyDocumentKey = (id: string): string[] =>
  VISIBILITIES.flatMap((visibility) => {
    const { document, text, json } = documentKeys(id, visibility);
    return [document, text, json];
  });

export interface KeyCopy {
  from: string;
  to: string;
}

export function promotionCopies(id: string): KeyCopy[] {
  const from = documentKeys(id, "private");
  const to = documentKeys(id, "public");
  return [
    { from: from.document, to: to.document },
    { from: from.text, to: to.text },
    { from: from.json, to: to.json },
  ];
}

export function publicUrl(key: string): string {
  if (key.startsWith(PRIVATE_PREFIX)) throw new Error(`${key} is private and has no public URL`);
  return `${PUBLIC_ORIGIN}/${key}`;
}
export const documentUrl = (id: string): string => publicUrl(documentKey(id));
export const extractedTextUrl = (id: string): string => publicUrl(extractedTextKey(id));
