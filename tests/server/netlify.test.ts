import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test, { type Mock, type TestContext } from "node:test";
import { inspect } from "node:util";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { handler as lambdaProgress } from "../../aws/progress.ts";
import netlifyProgress from "../../netlify/functions/progress.mts";
import type { LambdaProgressEvent } from "../../src/server/progress/lambda-transport.ts";
import { progressObjectKey } from "../../src/server/progress/s3-store.ts";
import { currentProgressVersion } from "../../src/shared/progress.ts";
import {
  bank,
  bankId,
  bankRevision,
  blobsEnvironment,
  entryOf,
  invokeCredentialsUrl,
  mockS3Bucket,
  newKey,
  oversizedBody,
  readProgress,
  sha256,
  storedProfile,
  studyClient,
  useEnvironment
} from "./support.ts";

const config = {
  ESHIP_AWS_PROGRESS_FUNCTION: "arn:aws:lambda:eu-north-1:123456789012:function:study-progress",
  ESHIP_AWS_PROGRESS_REGION: "eu-north-1",
  ESHIP_S3_BUCKET: "test-bucket"
};
const credential = { accessKeyId: "unused-test-key", secretAccessKey: "unused-test-secret" };
const savedRecords = {
  Q1: { signature: "example", record: { recallAttempts: 1, practiceCount: 1, everIncorrect: true } }
};

interface InvokeAnswer {
  StatusCode: number;
  FunctionError?: string;
  Payload?: Uint8Array;
}

/** The deploy's Blobs store; `value` is what it holds under the invoke credentials key, a string being raw text. */
function mockBlobs(t: TestContext) {
  const blobs: { value: Record<string, string> | string | null; reads: number } = { value: credential, reads: 0 };
  t.mock.method(globalThis, "fetch", (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(request.url, invokeCredentialsUrl, "only the Blobs store may be fetched");
    assert.equal(request.method, "GET");
    assert.equal(request.headers.get("Authorization"), "Bearer blob-test-token");
    blobs.reads += 1;
    const { value } = blobs;
    if (value === null) return Promise.resolve(new Response(null, { status: 404 }));
    return Promise.resolve(typeof value === "string" ? new Response(value) : Response.json(value));
  });
  return blobs;
}

/**
 * The Lambda service: checks each invocation against the deploy's configuration and the Blobs credentials, then runs
 * the real Lambda handler and adds headers the Netlify function must drop. A set `failure` is answered instead.
 */
function mockLambda(t: TestContext, blobs: { value: unknown }) {
  const lambda: { failure?: InvokeAnswer; events: LambdaProgressEvent[]; clients: Set<LambdaClient> } = {
    events: [],
    clients: new Set()
  };
  const invoke = t.mock.method(
    LambdaClient.prototype,
    "send",
    async function (this: LambdaClient, command: unknown, options?: { abortSignal?: unknown }) {
      assert.ok(command instanceof InvokeCommand);
      assert.ok(options?.abortSignal instanceof AbortSignal);
      assert.equal(command.input.FunctionName, config.ESHIP_AWS_PROGRESS_FUNCTION);
      assert.equal(command.input.InvocationType, "RequestResponse");
      assert.equal(await this.config.region(), config.ESHIP_AWS_PROGRESS_REGION);
      const { accessKeyId, secretAccessKey } = await this.config.credentials();
      assert.deepEqual({ accessKeyId, secretAccessKey }, blobs.value);
      lambda.clients.add(this);
      if (lambda.failure) return lambda.failure;

      assert.ok(command.input.Payload instanceof Uint8Array);
      const event = JSON.parse(new TextDecoder().decode(command.input.Payload)) as LambdaProgressEvent;
      lambda.events.push(event);
      const result = await lambdaProgress(event);
      Object.assign(result.headers, { "set-cookie": "ignored=1", authorization: "ignored", "x-upstream": "ignored" });
      return { StatusCode: 200, Payload: Buffer.from(JSON.stringify(result)) };
    }
  );
  return { lambda, invoke, destroyed: t.mock.method(LambdaClient.prototype, "destroy") };
}

/** Netlify → Lambda → S3 in one process, mocked only where it meets Blobs, Lambda and S3; console.error is captured. */
function deploy(t: TestContext, environment: Record<string, string | undefined> = config) {
  useEnvironment(t, { ...blobsEnvironment, ...environment });
  const errors = t.mock.method(console, "error", () => undefined);
  const blobs = mockBlobs(t);
  return { blobs, errors, bucket: mockS3Bucket(t), ...mockLambda(t, blobs) };
}

async function expectUnavailable(response: Response): Promise<void> {
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "progress_unavailable" });
}

/** Each 503 logged its error, and nothing logged holds the resume key, the upstream key or a credential. */
function assertReported(errors: Mock<typeof console.error>, messages: string[], key: string): void {
  const logged = errors.mock.calls.map(call => call.arguments as unknown[]);
  assert.deepEqual(
    logged.map(args => args.map(arg => (arg instanceof Error ? arg.message : arg))),
    messages.map(message => [message])
  );
  const text = inspect(logged, { depth: 5 });
  for (const secret of [key, sha256(`study-progress-v2:${key}`), credential.secretAccessKey, "not-json-secret"]) {
    assert.equal(text.includes(secret), false, "a secret reached the logs");
  }
}

test("Netlify fails closed and reports it when the deploy lacks the Lambda function or region", async t => {
  const { blobs, invoke, errors } = deploy(t, { ...config, ESHIP_AWS_PROGRESS_FUNCTION: undefined });
  const key = newKey();
  const sync = studyClient(netlifyProgress, key);
  await expectUnavailable(await sync());
  process.env.ESHIP_AWS_PROGRESS_FUNCTION = config.ESHIP_AWS_PROGRESS_FUNCTION;
  delete process.env.ESHIP_AWS_PROGRESS_REGION;
  await expectUnavailable(await sync());
  assert.equal(blobs.reads, 0);
  assert.equal(invoke.mock.callCount(), 0);
  assertReported(errors, ["AWS progress function is not configured", "AWS progress invocation region is missing"], key);
});

test("Netlify and Lambda serve a migrated resume link and drop the Lambda's extra headers", async t => {
  const { bucket, lambda } = deploy(t);
  const key = newKey();
  bucket.objects.set(progressObjectKey(storedProfile(key), bankId), {
    etag: "migrated",
    body: JSON.stringify({ revision: 1, records: savedRecords })
  });
  const migrated = await studyClient(netlifyProgress, key, { ignored: "do-not-forward" })();
  for (const name of ["Set-Cookie", "Authorization", "X-Upstream"]) assert.equal(migrated.headers.get(name), null);
  assert.deepEqual(await readProgress(migrated), { revision: 1, records: savedRecords });

  const [event] = lambda.events;
  assert.ok(event);
  assert.equal(event.rawPath, "/api/progress");
  assert.equal(event.rawQueryString, new URLSearchParams({ bank: bankId }).toString());
  assert.equal(event.readVersion, currentProgressVersion);
  assert.equal(event.writeVersion, undefined);
  assert.deepEqual(event.headers, { Authorization: `Bearer ${sha256(`study-progress-v2:${key}`)}` });
  assert.equal(event.body, undefined);
});

test("Netlify and Lambda let exactly one of two concurrent saves win", async t => {
  const { bucket, lambda } = deploy(t);
  const key = newKey();
  const objectKey = progressObjectKey(storedProfile(key), bankId);
  bucket.objects.set(objectKey, { etag: "migrated", body: JSON.stringify({ revision: 1, records: savedRecords }) });
  const sync = studyClient(netlifyProgress, key);
  const current = await readProgress(await sync());
  entryOf(current, "Q1").record = { recallAttempts: 2, practiceCount: 2, everIncorrect: true };

  const overlap = await Promise.all([sync(current), sync(current)]);
  assert.deepEqual(overlap.map(response => response.status).sort(), [200, 409]);
  const latest = { ...current, revision: 2 };
  assert.deepEqual(await readProgress(await sync()), latest);
  assert.deepEqual(JSON.parse(bucket.objects.get(objectKey)?.body ?? ""), latest);
  const save = lambda.events.find(event => event.requestContext.http.method === "PUT");
  assert.ok(save);
  assert.equal(save.writeVersion, currentProgressVersion);
  assert.equal(save.writeBankRevision, bankRevision);
  assert.deepEqual(save.headers, {
    Authorization: `Bearer ${sha256(`study-progress-v2:${key}`)}`,
    "Content-Type": "application/json"
  });
  assert.deepEqual(await readProgress(await studyClient(netlifyProgress, key, { bank })()), {
    revision: 0,
    records: {}
  });
});

test("Netlify keeps one Lambda client per credentials and releases the replaced one", async t => {
  const { blobs, lambda, destroyed } = deploy(t);
  const sync = studyClient(netlifyProgress, newKey());
  await readProgress(await sync());
  await readProgress(await sync());
  assert.equal(lambda.clients.size, 1);
  assert.equal(destroyed.mock.callCount(), 0);

  blobs.value = { ...credential, secretAccessKey: "rotated-test-secret" };
  await readProgress(await sync());
  assert.equal(lambda.clients.size, 2);
  assert.deepEqual(
    destroyed.mock.calls.map(call => call.this),
    [...lambda.clients].slice(0, 1)
  );
});

test("Netlify refuses keyless and oversized requests before reading credentials", async t => {
  const { blobs, invoke } = deploy(t);
  const send = (init: RequestInit) => studyClient(request => netlifyProgress(new Request(request, init)), newKey())();
  const keyless = await send({ headers: {} });
  assert.equal(keyless.status, 401);
  assert.equal(keyless.headers.get("WWW-Authenticate"), "Bearer");
  const oversized = await send({ method: "PUT", body: oversizedBody(), duplex: "half" });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "progress_too_large" });
  assert.equal(blobs.reads, 0);
  assert.equal(invoke.mock.callCount(), 0);
});

test("Netlify reports missing credentials and failed invocations, and answers 503", async t => {
  const { blobs, lambda, invoke, errors } = deploy(t);
  const key = newKey();
  const sync = studyClient(netlifyProgress, key);
  for (const value of [null, { accessKeyId: "unused-test-key" }, "not-json-secret"]) {
    blobs.value = value;
    await expectUnavailable(await sync());
  }
  assert.equal(invoke.mock.callCount(), 0);

  blobs.value = credential;
  for (const failure of [
    { StatusCode: 200, FunctionError: "Unhandled", Payload: Buffer.from("{}") },
    { StatusCode: 202 },
    { StatusCode: 200, Payload: Buffer.from("{}") }
  ]) {
    lambda.failure = failure;
    await expectUnavailable(await sync());
  }
  assertReported(
    errors,
    [
      "AWS progress invocation credentials are missing",
      "AWS progress invocation credentials are missing",
      "The AWS invoke credentials blob is not valid JSON",
      "AWS progress invocation failed",
      "AWS progress invocation failed",
      "Invalid AWS progress response"
    ],
    key
  );
});

test("Netlify treats a Lambda answer with a non-string header as unavailable", async t => {
  useEnvironment(t, { ...blobsEnvironment, ...config });
  const errors = t.mock.method(console, "error", () => undefined);
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(credential)));
  let headers: Record<string, unknown> = {};
  t.mock.method(LambdaClient.prototype, "send", () => {
    const result = { statusCode: 200, headers, body: '{"revision":0,"records":{}}', isBase64Encoded: false };
    return Promise.resolve({ StatusCode: 200, Payload: Buffer.from(JSON.stringify(result)) });
  });
  const key = newKey();
  const sync = studyClient(netlifyProgress, key, { bank });

  headers = { "Content-Type": "application/json", "X-Count": "1" };
  assert.deepEqual(await readProgress(await sync()), { revision: 0, records: {} });
  headers = { "Content-Type": "application/json", "X-Count": 1 };
  await expectUnavailable(await sync());
  assertReported(errors, ["Invalid AWS progress response"], key);
});
