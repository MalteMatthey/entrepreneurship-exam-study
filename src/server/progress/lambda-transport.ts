import { Buffer } from "node:buffer";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { getDeployStore, getStore } from "@netlify/blobs";
import { isObject } from "../../shared/decode.ts";
import { currentBank, currentProgressVersion, progressApiPath } from "../../shared/progress.ts";
import { parseJson } from "./http.ts";
import type { Upstream, UpstreamRequest } from "./proxy.ts";

export interface LambdaProgressEvent {
  rawPath: string;
  rawQueryString?: string;
  readVersion?: string;
  writeVersion?: string;
  writeBankRevision?: string;
  requestContext: { http: { method: string } };
  headers?: Record<string, string>;
  body?: string | null;
  isBase64Encoded?: boolean;
}

export interface LambdaProgressResult {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  isBase64Encoded: false;
}

interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
}

function isFilled(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isCredentials(value: unknown): value is Credentials {
  return isObject(value) && isFilled(value.accessKeyId) && isFilled(value.secretAccessKey);
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isObject(value) && Object.values(value).every(item => typeof item === "string");
}

function isLambdaResult(value: unknown): value is Partial<LambdaProgressResult> & { statusCode: number; body: string } {
  return (
    isObject(value) &&
    Number.isInteger(value.statusCode) &&
    typeof value.body === "string" &&
    value.isBase64Encoded === false &&
    (value.headers === undefined || isStringRecord(value.headers))
  );
}

async function invoke(client: LambdaClient, functionName: string, request: UpstreamRequest): Promise<Response> {
  const { method, query, headers, body, signal, allowExams } = request;
  const event: LambdaProgressEvent = {
    rawPath: progressApiPath,
    rawQueryString: query,
    requestContext: { http: { method } },
    headers,
    ...(method === "GET" && allowExams === true && { readVersion: currentProgressVersion }),
    ...(method === "PUT" && { writeVersion: currentProgressVersion, writeBankRevision: currentBank.revision }),
    ...(body && { body: Buffer.from(body).toString("base64"), isBase64Encoded: true })
  };
  const { StatusCode, FunctionError, Payload } = await client.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "RequestResponse",
      Payload: Buffer.from(JSON.stringify(event))
    }),
    { abortSignal: signal }
  );
  if (StatusCode !== 200 || FunctionError || !Payload) throw new Error("AWS progress invocation failed");

  const result = parseJson(new TextDecoder("utf-8", { fatal: true }).decode(Payload), "AWS progress response");
  if (!isLambdaResult(result)) throw new Error("Invalid AWS progress response");
  return new Response(result.body, {
    status: result.statusCode,
    ...(result.headers !== undefined && { headers: result.headers })
  });
}

/** The function and region of the deploy's progress Lambda; throws before any network call when either is missing. */
function lambdaTarget(): { functionName: string; region: string } {
  const { ESHIP_AWS_PROGRESS_FUNCTION: functionName, ESHIP_AWS_PROGRESS_REGION: region } = process.env;
  if (!functionName) throw new Error("AWS progress function is not configured");
  if (!region) throw new Error("AWS progress invocation region is missing");
  return { functionName, region };
}

const invokeCredentialKey = "aws-lambda-invoke";
const invokeStore = () => getDeployStore({ name: "study-sync-private", consistency: "strong" });

function decodeInvokeCredentials(text: unknown): Credentials {
  const credentials = typeof text === "string" ? parseJson(text, "The AWS invoke credentials blob") : null;
  if (!isCredentials(credentials)) throw new Error("AWS progress invocation credentials are missing");
  return credentials;
}

export async function provisionProgressInvokeCredential(bundleSha256: string): Promise<void> {
  const releaseStore = getStore({ name: "study-sync-release", consistency: "strong" });
  const text = await releaseStore.get("approved-release", { type: "text" });
  const release = parseJson(text, "The approved progress release");
  if (!isObject(release) || release.lambdaBundleSha256 !== bundleSha256) {
    throw new Error("The Lambda bundle needs an approved AWS rollout.");
  }
  if (!isCredentials(release.credentials)) throw new Error("The release invoke credential is missing");
  await invokeStore().setJSON(invokeCredentialKey, release.credentials);
}

async function invokeCredentials(): Promise<Credentials> {
  return decodeInvokeCredentials(await invokeStore().get(invokeCredentialKey, { type: "text" }));
}

/** One Lambda client at a time, replaced when the region or the credentials change. */
function lambdaClients(): (region: string, credentials: Credentials) => LambdaClient {
  let cached: (Credentials & { region: string; client: LambdaClient }) | undefined;
  return (region, { accessKeyId, secretAccessKey }) => {
    if (cached?.region !== region || cached.accessKeyId !== accessKeyId || cached.secretAccessKey !== secretAccessKey) {
      // Release the sockets of the client for the previous credentials; Lambda runs one request per instance at a time.
      cached?.client.destroy();
      const client = new LambdaClient({ region, credentials: { accessKeyId, secretAccessKey } });
      cached = { region, accessKeyId, secretAccessKey, client };
    }
    return cached.client;
  };
}

/** Invokes the private progress Lambda, reading its configuration and credentials afresh on every call. */
export function createLambdaUpstream(): Upstream {
  const clientFor = lambdaClients();
  return async request => {
    const { functionName, region } = lambdaTarget();
    return invoke(clientFor(region, await invokeCredentials()), functionName, request);
  };
}
