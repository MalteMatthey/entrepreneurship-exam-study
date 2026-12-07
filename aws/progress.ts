import { Buffer } from "node:buffer";
import { S3Client } from "@aws-sdk/client-s3";
import { handleProgress } from "../src/server/progress/api.ts";
import { jsonError, progressMethod } from "../src/server/progress/http.ts";
import type { LambdaProgressEvent, LambdaProgressResult } from "../src/server/progress/lambda-transport.ts";
import { createS3ProgressStore } from "../src/server/progress/s3-store.ts";
import { currentProgressVersion, isCurrentProgressRelease, progressApiPath } from "../src/shared/progress.ts";

const client = new S3Client({});
const forwardedHeaders = ["Authorization", "Content-Type", "Content-Length"];
const requestTimeout = 5000;

async function lambdaResult(response: Response): Promise<LambdaProgressResult> {
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
    isBase64Encoded: false
  };
}

function apiRequest(event: LambdaProgressEvent, method: "GET" | "PUT"): Request {
  const url = new URL(progressApiPath, "https://progress.invalid");
  url.search = event.rawQueryString ?? "";
  const incoming = new Headers(event.headers);
  const headers = new Headers();
  for (const name of forwardedHeaders) {
    const value = incoming.get(name);
    if (value !== null) headers.set(name, value);
  }
  const body =
    method === "PUT" && event.body != null
      ? Buffer.from(event.body, event.isBase64Encoded ? "base64" : "utf8")
      : undefined;
  return new Request(url, {
    method,
    headers,
    ...(body !== undefined && { body }),
    signal: AbortSignal.timeout(requestTimeout)
  });
}

export async function handler(event: LambdaProgressEvent): Promise<LambdaProgressResult> {
  if (event.rawPath !== progressApiPath) return lambdaResult(jsonError(404, "not_found"));
  // Checked before building the Request, whose constructor throws on TRACE, TRACK and CONNECT.
  const method = progressMethod(event.requestContext.http.method);
  if (method instanceof Response) return lambdaResult(method);
  // Older immutable Netlify deploys can still invoke this function after the site switches versions.
  if (method === "PUT" && !isCurrentProgressRelease(event.writeVersion, event.writeBankRevision)) {
    return lambdaResult(jsonError(410, "reload_after_bank_update"));
  }
  // Without a bucket the SDK fails before sending anything, which reports progress as unavailable.
  const store = createS3ProgressStore(client, process.env.ESHIP_S3_BUCKET ?? "");
  const allowExams = event.readVersion === currentProgressVersion;
  return lambdaResult(await handleProgress(apiRequest(event, method), store, undefined, { allowExams }));
}
