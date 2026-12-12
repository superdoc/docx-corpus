export interface Storage {
  read(key: string): Promise<Uint8Array | null>;

  write(key: string, content: Uint8Array | string): Promise<void>;

  writeIfNotExists(key: string, content: Uint8Array): Promise<boolean>;

  delete(key: string): Promise<void>;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  endpoint?: string;
}
