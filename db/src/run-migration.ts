import { psqlInvocation } from "@docx-corpus/shared/psql";

export async function runMigration(databaseUrl: string, schema: string, file: string) {
  const { cmd, env } = psqlInvocation(
    databaseUrl,
    new URL(`../migrations/${file}`, import.meta.url).pathname,
  );
  const proc = Bun.spawn(cmd, {
    env: { ...process.env, ...env, PGOPTIONS: `-c search_path=${schema}` },
    stdout: "ignore",
    stderr: "pipe",
  });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(`${file} failed: ${stderr.trim()}`);
}
