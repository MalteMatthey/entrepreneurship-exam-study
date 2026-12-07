import { progressApiPath } from "../../shared/progress.ts";
import { handleProgress, type ProgressStore } from "./api.ts";
import { createMemoryProgressStore } from "./memory-store.ts";
import { createProgressProxy, type Upstream } from "./proxy.ts";

/** Hands upstream calls straight to `handleProgress`, in place of the Lambda invocation. */
export function createInProcessUpstream(store: ProgressStore): Upstream {
  return ({ method, query, headers, body, allowExams, signal }) =>
    handleProgress(
      new Request(`https://progress.invalid${progressApiPath}?${query}`, {
        method,
        headers,
        ...(body !== undefined && { body }),
        signal
      }),
      store,
      undefined,
      { allowExams: allowExams ?? true }
    );
}

/** A local stand-in for Netlify → Lambda → S3 that keeps progress in memory for the life of the process. */
export function createLocalProgressApi(): (request: Request) => Promise<Response> {
  return createProgressProxy(createInProcessUpstream(createMemoryProgressStore()));
}
