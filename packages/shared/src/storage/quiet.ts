import { Readable, Writable } from "node:stream";

const UPLOAD_PIECE_BYTES = 64 * 1024;

export interface QuietLimits {
  idleMs: number;
  uploadIdleMs: number;
}

interface HttpMessage {
  body?: unknown;
}

interface HttpRequest extends HttpMessage {
  clone(): HttpRequest;
}

interface HttpOptions {
  abortSignal?: unknown;
}

interface HttpHandler {
  handle(request: HttpRequest, options?: HttpOptions): Promise<{ response: HttpMessage }>;
}

function watchdog(idleMs: number, giveUp: (err: Error) => void) {
  const quiet = () =>
    giveUp(Object.assign(new Error(`R2 went quiet for ${idleMs} ms`), { name: "TimeoutError" }));
  let timer = setTimeout(quiet, idleMs);
  const stop = () => clearTimeout(timer);
  return {
    stop,
    moved() {
      stop();
      timer = setTimeout(quiet, idleMs);
    },
  };
}

function* piecesOf(bytes: Uint8Array, moved: () => void) {
  for (let at = 0; at < bytes.length; at += UPLOAD_PIECE_BYTES) {
    moved();
    yield bytes.subarray(at, at + UPLOAD_PIECE_BYTES);
  }
}

async function* chunksOf(body: AsyncIterable<unknown> & Readable, idleMs: number) {
  const watch = watchdog(idleMs, (err) => body.destroy(err));
  try {
    for await (const chunk of body) {
      watch.stop();
      yield chunk;
      watch.moved();
    }
  } finally {
    watch.stop();
  }
}

function downloadThatGivesUp(body: Readable, idleMs: number): Readable {
  const watched = Readable.from(chunksOf(body, idleMs), { objectMode: false });
  const pipe = watched.pipe.bind(watched);
  watched.pipe = (destination, options) => {
    watched.once("error", (err) => {
      if (destination instanceof Writable) destination.on("error", () => {}).destroy(err);
    });
    return pipe(destination, options);
  };
  return watched;
}

export function giveUpWhenQuiet(handler: HttpHandler, { idleMs, uploadIdleMs }: QuietLimits): void {
  const handle = handler.handle.bind(handler);
  handler.handle = async (request, options = {}) => {
    const controller = new AbortController();
    const signals = [controller.signal];
    if (options.abortSignal instanceof AbortSignal) signals.push(options.abortSignal);
    let quiet: Error | undefined;
    let settled = false;
    const sent = request.clone();
    const { body } = sent;
    const large = body instanceof Uint8Array && body.length > UPLOAD_PIECE_BYTES;
    const watch = watchdog(large ? uploadIdleMs : idleMs, (err) => {
      quiet = err;
      controller.abort(err);
    });
    if (large) {
      sent.body = Readable.from(
        piecesOf(body, () => {
          if (!settled) watch.moved();
        }),
        { objectMode: false },
      );
    }
    try {
      const output = await handle(sent, { ...options, abortSignal: AbortSignal.any(signals) });
      const { response } = output;
      if (response.body instanceof Readable) {
        response.body = downloadThatGivesUp(response.body, idleMs);
      }
      return output;
    } catch (err) {
      throw quiet ?? err;
    } finally {
      settled = true;
      watch.stop();
    }
  };
}
