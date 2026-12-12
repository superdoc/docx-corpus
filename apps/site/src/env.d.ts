interface ImportMetaEnv {
  readonly DATABASE_URL: string;
  readonly PUBLIC_CLERK_PUBLISHABLE_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
