import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MALFORMED_RESPONSE, pythonWorkerPool, WORKER_CRASHED, type WorkerPool } from "./worker";

const SERVER = join(import.meta.dir, "..", "python", "fake_extract_server.py");

let dir: string;
let pool: WorkerPool;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "worker-test-"));
  pool = pythonWorkerPool(["python3", SERVER]);
});

afterEach(async () => {
  await pool.stop();
  await rm(dir, { recursive: true, force: true });
});

async function doc(name: string, content: string): Promise<string> {
  const path = join(dir, `${name}.docx`);
  await Bun.write(path, content);
  return path;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(20);
  return !alive(pid);
}

test("a worker that crashes leaves the other workers of its server answering", async () => {
  const [a, b] = await Promise.all([pool.start(), pool.start()]);

  await expect(a.extract(await doc("a", "crash"))).rejects.toThrow(WORKER_CRASHED);
  expect(await b.extract(await doc("b", "ok"))).toMatchObject({ success: true });
  const c = await pool.start();
  expect(await c.extract(await doc("c", "ok"))).toMatchObject({ success: true });

  await Promise.all([a.stop(), b.stop(), c.stop()]);
});

test("stopping a hung worker kills its process and leaves the others answering", async () => {
  const [a, b] = await Promise.all([pool.start(), pool.start()]);
  const pidFile = join(dir, "pid");
  const hung = a.extract(await doc("a", `hang:${pidFile}`));
  for (let i = 0; i < 50 && !(await Bun.file(pidFile).exists()); i++) await Bun.sleep(20);
  const pid = Number(await Bun.file(pidFile).text());

  await a.stop();

  await expect(hung).rejects.toThrow(WORKER_CRASHED);
  expect(await gone(pid)).toBe(true);
  expect(await b.extract(await doc("b", "ok"))).toMatchObject({ success: true });
  await b.stop();
});

test("a server that dies is replaced by the next start, and its workers keep answering", async () => {
  const a = await pool.start();

  expect(await a.extract(await doc("a", "kill-server"))).toMatchObject({ success: true });
  const b = await pool.start();

  expect(await a.extract(await doc("a2", "ok"))).toMatchObject({ success: true });
  expect(await b.extract(await doc("b", "ok"))).toMatchObject({ success: true });
  await Promise.all([a.stop(), b.stop()]);
});

test("what a library prints to stdout neither reaches the answers nor fills a pipe", async () => {
  const quiet = pythonWorkerPool(["python3", SERVER, "quiet"]);
  try {
    const a = await quiet.start();

    expect(await a.extract(await doc("a", "noisy"))).toMatchObject({ success: true });
    expect(await a.extract(await doc("b", "noisy"))).toMatchObject({ success: true });
    await a.stop();
  } finally {
    await quiet.stop();
  }
});

test("a worker whose hello carries no usable process ID is not started", async () => {
  const badPid = pythonWorkerPool(["python3", SERVER, "bad-pid"]);
  try {
    await expect(badPid.start()).rejects.toThrow("did not send its process ID");
  } finally {
    await badPid.stop();
  }
});

test("a temporary directory too long for a socket path does not stop the server", async () => {
  const long = join(dir, "t".repeat(100));
  await mkdir(long);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = long;
  const server = pythonWorkerPool(["python3", SERVER]);
  try {
    const a = await server.start();
    expect(await a.extract(await doc("a", "ok"))).toMatchObject({ success: true });
    await a.stop();
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await server.stop();
  }
});

test.each([
  ["garbled", MALFORMED_RESPONSE],
  ["unready", "did not signal ready"],
  ["uninitialized", "did not signal initialized"],
])("a %s server is not started", async (mode, error) => {
  const server = pythonWorkerPool(["python3", SERVER, mode]);
  try {
    await expect(server.start()).rejects.toThrow(error);
  } finally {
    await server.stop();
  }
});
