import { createHash } from "node:crypto";
import { parseJson as parseUntrustedJson } from "../../shared/decode.ts";
import { maxProgressBodyBytes } from "../../shared/progress.ts";

export const maxBodyBytes = maxProgressBodyBytes;

export const responseHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff"
} as const;

export function jsonError(status: number, error: string, headers: Record<string, string> = {}): Response {
  return Response.json({ error }, { status, headers: { ...responseHeaders, ...headers } });
}

/** The sync key from `Authorization: Bearer <64 lowercase hex characters>`, or the 401 that refuses the request. */
export function syncKey(request: Request): string | Response {
  const [, key] = /^Bearer ([0-9a-f]{64})$/.exec(request.headers.get("Authorization") ?? "") ?? [];
  return key ?? jsonError(401, "invalid_sync_key", { "WWW-Authenticate": "Bearer" });
}

/** The method of a progress request, or the 405 that refuses any other. */
export function progressMethod(method: string): "GET" | "PUT" | Response {
  return method === "GET" || method === "PUT" ? method : jsonError(405, "method_not_allowed", { Allow: "GET, PUT" });
}

/** Sees every failure that answers 503. It gets the error alone: never a sync key, a header or a body. */
export type ErrorReporter = (error: unknown) => void;

/** The default reporter: the platform log (Netlify function log, CloudWatch), looked up on each call. */
export const logError: ErrorReporter = error => {
  console.error(error);
};

/** The 503 for a failure the client cannot fix, once `onError` has seen it. */
export function unavailable(error: unknown, onError: ErrorReporter): Response {
  onError(error);
  return jsonError(503, "progress_unavailable");
}

/**
 * `JSON.parse` for stored progress and AWS answers. Its error names `what` and drops V8's message, which quotes the
 * text it failed on: saved progress or invoke credentials must not reach the logs.
 */
export function parseJson(text: string, what: string): unknown {
  const parsed = parseUntrustedJson(text);
  if (!parsed.ok) throw new Error(`${what} is not valid JSON`);
  return parsed.value;
}

export function isJsonMediaType(contentType: string | null): boolean {
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** Returns the body, empty if there is none, or null once it exceeds `maxBodyBytes`. */
export async function readBoundedBody(request: Request): Promise<Uint8Array | null> {
  if (Number(request.headers.get("Content-Length")) > maxBodyBytes) return null;
  if (!request.body) return new Uint8Array();

  const reader: ReadableStreamDefaultReader<Uint8Array> = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}
