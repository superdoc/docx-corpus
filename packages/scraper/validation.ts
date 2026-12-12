const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];

export interface ValidationResult {
  isValid: boolean;
  error?: string;
}

export function validateDocx(data: Uint8Array): ValidationResult {
  if (data.length < 100) {
    return { isValid: false, error: "File too small to be valid docx" };
  }

  if (!hasZipMagic(data)) {
    return {
      isValid: false,
      error: "Not a valid ZIP file (wrong magic bytes)",
    };
  }

  const text = new TextDecoder("utf-8", { fatal: false }).decode(data);

  if (!text.includes("[Content_Types].xml")) {
    return {
      isValid: false,
      error: "Missing [Content_Types].xml - not a valid Office document",
    };
  }

  if (!text.includes("word/document")) {
    return {
      isValid: false,
      error: "Missing word/document.xml - not a valid Word document",
    };
  }

  return { isValid: true };
}

function hasZipMagic(data: Uint8Array): boolean {
  if (data.length < ZIP_MAGIC.length) return false;

  for (let i = 0; i < ZIP_MAGIC.length; i++) {
    if (data[i] !== ZIP_MAGIC[i]) return false;
  }
  return true;
}

export type DocxCheck =
  | { valid: true; sha256: string; sizeBytes: number }
  | { valid: false; sizeBytes: number; error: string };

export async function inspectDocx(content: Uint8Array): Promise<DocxCheck> {
  const validation = validateDocx(content);
  if (!validation.isValid) {
    return { valid: false, sizeBytes: content.length, error: validation.error ?? "Not a docx" };
  }
  return { valid: true, sha256: await computeHash(content), sizeBytes: content.length };
}

export async function computeHash(data: Uint8Array): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, "0")).join("");
}
