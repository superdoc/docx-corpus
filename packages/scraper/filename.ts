const FALLBACK = "unknown.docx";
const WORD_EXTENSION = /\.(docx|docm|dotx|dotm|doc|dot)$/i;

function clean(name: string | undefined): string | null {
  const base = name
    ?.split(/[/\\]/)
    .pop()
    ?.replace(/\p{Cc}/gu, "")
    .trim();
  return base && !/^\.+$/.test(base) ? base : null;
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function decodeLatin1(value: string): string | null {
  return /%(?![0-9a-f]{2})/i.test(value)
    ? null
    : value.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The file name a Content-Disposition header gives, preferring the RFC 5987 `filename*` form. */
export function filenameFromContentDisposition(header: string): string | null {
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(header);
  const [, charset, encoded] = extended ?? [];
  if (charset !== undefined && encoded !== undefined) {
    const value = encoded.trim().replace(/^"|"$/g, "");
    const latin1 = /^iso-8859-1$/i.test(charset);
    const name = clean((latin1 ? decodeLatin1(value) : decode(value)) ?? undefined);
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
