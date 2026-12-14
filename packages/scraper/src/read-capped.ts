export async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array | number> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return size;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function readResponseCapped(
  response: Response,
  maxBytes: number,
): Promise<{ bytes: Uint8Array } | { tooLarge: number; declared: boolean }> {
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return { tooLarge: declared, declared: true };
  }
  if (!response.body) return { bytes: new Uint8Array() };
  const read = await readCapped(response.body, maxBytes);
  return typeof read === "number" ? { tooLarge: read, declared: false } : { bytes: read };
}
