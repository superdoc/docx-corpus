const FALLBACK = "unknown.docx";
const WORD_EXTENSION = /\.(docx|docm|dotx|dotm|doc|dot)$/i;

function clean(name: string | undefined): string | null {
  const base = name
    ?.split(/[/\\]/)
    .pop()
    ?.replace(/\p{Cc}/gu, "")
    .trim();
  return base ? base : null;
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/** The file name a Content-Disposition header gives, preferring the RFC 5987 `filename*` form. */
export function filenameFromContentDisposition(header: string): string | null {
  const extended = /filename\*\s*=\s*[^']*'[^']*'([^;]+)/i.exec(header);
  if (extended) {
    const name = clean(decode(extended[1].trim().replace(/^"|"$/g, "")) ?? undefined);
    if (name) return name;
  }
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(header);
  if (!plain) return null;
  return clean(plain[1]?.replace(/\\(.)/g, "$1") ?? plain[2]);
}

/** The URL's last path segment, only when it has a Word file extension. */
export function filenameFromUrl(url: string): string | null {
  let segment: string | undefined;
  try {
    segment = new URL(url).pathname.split("/").pop();
  } catch {
    return null;
  }
  const name = clean(decode(segment ?? "") ?? segment);
  return name && WORD_EXTENSION.test(name) ? name : null;
}

/**
 * The name to store as a document's original_filename: the Content-Disposition name when the
 * response had one, else the URL's file name, else "unknown.docx" as the API, site and dataset
 * already show for documents without one.
 */
export function originalFilename(url: string, contentDisposition?: string): string {
  return (
    (contentDisposition && filenameFromContentDisposition(contentDisposition)) ||
    filenameFromUrl(url) ||
    FALLBACK
  );
}
