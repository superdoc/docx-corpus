/**
 * Storage abstraction for reading/writing files to local filesystem or R2.
 */

export interface Storage {
  /** Read file contents, returns null if not found */
  read(key: string): Promise<Uint8Array | null>;

  /** Write file contents (overwrites if exists) */
  write(key: string, content: Uint8Array | string): Promise<void>;

  /** Write file only if it doesn't exist, returns true if written */
  writeIfNotExists(key: string, content: Uint8Array): Promise<boolean>;

  /** Delete a file; deleting a missing file succeeds */
  delete(key: string): Promise<void>;
}

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  /** Another S3-compatible endpoint, such as a local one, in place of the account's R2 endpoint. */
  endpoint?: string;
}
