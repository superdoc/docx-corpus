import { crc32, deflateRawSync } from "node:zlib";

export interface ZipEntry {
  name: string;
  data: string | Uint8Array;
  method?: 0 | 8;
  zip64?: boolean;
  dataDescriptor?: boolean;
}

const encoder = new TextEncoder();
const MAX32 = 0xffffffff;
const UTF8_NAMES = 0x0800;

function bytesOf(data: string | Uint8Array): Uint8Array {
  return typeof data === "string" ? encoder.encode(data) : data;
}

function zip64Extra(values: number[]): Uint8Array {
  const extra = new DataView(new ArrayBuffer(4 + values.length * 8));
  extra.setUint16(0, 0x0001, true);
  extra.setUint16(2, values.length * 8, true);
  values.forEach((value, i) => extra.setBigUint64(4 + i * 8, BigInt(value), true));
  return new Uint8Array(extra.buffer);
}

function dataDescriptor(crc: number, compressed: number, raw: number, zip64: boolean) {
  const descriptor = new DataView(new ArrayBuffer(zip64 ? 24 : 16));
  descriptor.setUint32(0, 0x08074b50, true);
  descriptor.setUint32(4, crc, true);
  if (zip64) {
    descriptor.setBigUint64(8, BigInt(compressed), true);
    descriptor.setBigUint64(16, BigInt(raw), true);
  } else {
    descriptor.setUint32(8, compressed, true);
    descriptor.setUint32(12, raw, true);
  }
  return new Uint8Array(descriptor.buffer);
}

export function buildZip(entries: ZipEntry[], comment = ""): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const raw = bytesOf(entry.data);
    const method = entry.method ?? 8;
    const stored = method === 8 ? new Uint8Array(deflateRawSync(raw)) : raw;
    const crc = crc32(raw);
    const zip64 = entry.zip64 ?? false;
    const deferred = entry.dataDescriptor ?? false;
    const version = zip64 ? 45 : 20;
    const flags = UTF8_NAMES | (deferred ? 8 : 0);

    const localExtra = zip64 ? zip64Extra(deferred ? [0, 0] : [raw.length, stored.length]) : [];
    const descriptor = deferred ? dataDescriptor(crc, stored.length, raw.length, zip64) : [];
    const local = new Uint8Array(
      30 + name.length + localExtra.length + stored.length + descriptor.length,
    );
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, version, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    if (!deferred) lv.setUint32(14, crc, true);
    if (zip64) {
      lv.setUint32(18, MAX32, true);
      lv.setUint32(22, MAX32, true);
    } else if (!deferred) {
      lv.setUint32(18, stored.length, true);
      lv.setUint32(22, raw.length, true);
    }
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, localExtra.length, true);
    local.set(name, 30);
    local.set(localExtra, 30 + name.length);
    local.set(stored, 30 + name.length + localExtra.length);
    local.set(descriptor, 30 + name.length + localExtra.length + stored.length);
    locals.push(local);

    const centralExtra = zip64 ? zip64Extra([raw.length, stored.length, offset]) : [];
    const central = new Uint8Array(46 + name.length + centralExtra.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, version, true);
    cv.setUint16(6, version, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, zip64 ? MAX32 : stored.length, true);
    cv.setUint32(24, zip64 ? MAX32 : raw.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, centralExtra.length, true);
    cv.setUint32(42, zip64 ? MAX32 : offset, true);
    central.set(name, 46);
    central.set(centralExtra, 46 + name.length);
    centrals.push(central);

    offset += local.length;
  }

  const commentBytes = encoder.encode(comment);
  const centralSize = centrals.reduce((sum, c) => sum + c.length, 0);
  const end = new Uint8Array(22 + commentBytes.length);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, commentBytes.length, true);
  end.set(commentBytes, 22);

  const parts = [...locals, ...centrals, end];
  const zip = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    zip.set(part, at);
    at += part.length;
  }
  return zip;
}

export function declaringInflatedBytes(zip: Uint8Array, bytes: number): Uint8Array {
  const out = zip.slice();
  const view = new DataView(out.buffer);
  const directory = view.getUint32(out.length - 22 + 16, true);
  view.setUint32(directory + 24, bytes, true);
  return out;
}

export const CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';

export const PACKAGE_RELS =
  '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function documentXml(text = "Hello"): string {
  return `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${escapeXml(text)}</w:t></w:r></w:p></w:body></w:document>`;
}

export function docxEntries(text = "Hello"): ZipEntry[] {
  return [
    { name: "[Content_Types].xml", data: CONTENT_TYPES },
    { name: "_rels/.rels", data: PACKAGE_RELS },
    { name: "word/document.xml", data: documentXml(text) },
  ];
}

export function docxBytes(text = "Hello"): Uint8Array {
  return buildZip(docxEntries(text));
}
