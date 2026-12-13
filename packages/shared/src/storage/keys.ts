const PUBLIC_ORIGIN = "https://docxcorp.us";

export const documentKey = (id: string): string => `documents/${id}.docx`;
export const extractedTextKey = (id: string): string => `extracted/${id}.txt`;
export const extractedJsonKey = (id: string): string => `extracted/${id}.json`;

export const publicUrl = (key: string): string => `${PUBLIC_ORIGIN}/${key}`;
export const documentUrl = (id: string): string => publicUrl(documentKey(id));
export const extractedTextUrl = (id: string): string => publicUrl(extractedTextKey(id));
