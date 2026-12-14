import type { Storage } from "@docx-corpus/shared";
import { createHostPacer, type HostPacerOptions } from "../pacing";
import {
  DEFAULT_LIMITS,
  type DownloadLimits,
  type Http,
  type Locator,
  type SourceAdapter,
  type SourceContext,
  USER_AGENT,
} from "./types";

export interface ContextOptions {
  storage: Pick<Storage, "writeIfNotExists">;
  r2?: SourceContext["r2"];
  http?: Http;
  env?: SourceContext["env"];
  limits?: Partial<DownloadLimits>;
  pacer?: HostPacerOptions;
  signal?: AbortSignal;
}

export function createSourceContext(options: ContextOptions): SourceContext {
  const signal = options.signal ?? new AbortController().signal;
  return {
    r2: options.r2 ?? null,
    http: options.http ?? ((url, init) => fetch(url, init)),
    storage: options.storage,
    env: options.env ?? process.env,
    userAgent: USER_AGENT,
    limits: { ...DEFAULT_LIMITS, ...options.limits },
    pacer: createHostPacer({ ...options.pacer, signal }),
    signal,
  };
}

export function contextFor<L extends Locator>(
  adapter: SourceAdapter<L>,
  options: ContextOptions,
): SourceContext {
  return createSourceContext({
    ...options,
    limits: { ...adapter.limits, ...options.limits },
    pacer: { rates: adapter.pacing, ...options.pacer },
  });
}
