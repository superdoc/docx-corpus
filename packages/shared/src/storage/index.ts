export { createLocalStorage } from "./local";
export { createMemoryStorage, type MemoryStorage } from "./memory";
export { createR2Client, createR2Storage, isMissingObjectError } from "./r2";
export { r2TextWriter, type R2TextWriterOptions, type TextWriter } from "./text-writer";
export type { KeyAges, KeyListing, ListedKey, R2Config, Storage } from "./types";
