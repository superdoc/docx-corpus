export const CRLF2 = new Uint8Array([13, 10, 13, 10]);

export function bytes(...parts: (string | Uint8Array)[]): Uint8Array {
  const encoded = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : p));
  const result = new Uint8Array(encoded.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of encoded) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

export function warcRecord(
  httpHeader: string | Uint8Array,
  body: string | Uint8Array,
  terminator = false,
  warcHeaders = "",
) {
  const block = bytes(httpHeader, body);
  return bytes(
    `WARC/1.0\r\nWARC-Type: response\r\n${warcHeaders}Content-Length: ${block.length}\r\n\r\n`,
    block,
    terminator ? CRLF2 : new Uint8Array(),
  );
}

export function arcRecord(
  httpHeader: string | Uint8Array,
  body: string | Uint8Array,
  { countsNewline = true } = {},
) {
  const block = bytes(httpHeader, body);
  const length = block.length + (countsNewline ? 1 : 0);
  return bytes(
    `http://example.com/a.docx 192.0.2.1 20120128141606 application/msword ${length}\n`,
    block,
    "\n",
  );
}

export const text = (data: Uint8Array) => new TextDecoder().decode(data);
