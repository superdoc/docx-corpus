export interface Storage {
  read(key: string): Promise<Uint8Array | null>;

  exists(key: string): Promise<boolean>;

  write(key: string, content: Uint8Array | string): Promise<void>;

  writeIfNotExists(key: string, content: Uint8Array): Promise<boolean>;

  copy(from: string, to: string): Promise<boolean>;

  delete(key: string): Promise<void>;
}

export interface ListedKey {
  key: string;
  modified: number;
  etag: string;
}

export interface KeyListing {
  list(prefix: string): AsyncIterable<ListedKey>;
}

export interface KeyAges {
  modified(key: string): Promise<number | null>;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint?: string;
}
