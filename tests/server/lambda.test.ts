import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test from "node:test";
import { S3Client } from "@aws-sdk/client-s3";
import { handler as lambdaProgress } from "../../aws/progress.ts";
import type { LambdaProgressEvent } from "../../src/server/progress/lambda-transport.ts";
import { progressObjectKey } from "../../src/server/progress/s3-store.ts";
import { currentBank, currentProgressVersion } from "../../src/shared/progress.ts";
import { bank, mockS3Bucket, sha256, useEnvironment } from "./support.ts";

test("an older Netlify deploy cannot write to the current Lambda", async t => {
  const s3 = t.mock.method(S3Client.prototype, "send", () => Promise.reject(new Error("Unexpected bucket access")));
  const result = await lambdaProgress({
    rawPath: "/api/progress",
    rawQueryString: new URLSearchParams({ bank }).toString(),
    requestContext: { http: { method: "PUT" } },
    headers: { Authorization: `Bearer ${"a".repeat(64)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ revision: 0, records: {} })
  });
  assert.equal(result.statusCode, 410);
  assert.deepEqual(JSON.parse(result.body), { error: "reload_after_bank_update" });
  assert.equal(s3.mock.callCount(), 0);
});

test("Lambda bounds requests and only accepts the progress route", async t => {
  const s3 = t.mock.method(S3Client.prototype, "send", () =>
    Promise.reject(new Error("Malformed requests must not access the bucket"))
  );
  const event: LambdaProgressEvent = {
    rawPath: "/api/progress",
    rawQueryString: new URLSearchParams({ bank }).toString(),
    writeVersion: currentProgressVersion,
    writeBankRevision: currentBank.revision,
    requestContext: { http: { method: "PUT" } },
    headers: { Authorization: `Bearer ${"a".repeat(64)}`, "Content-Type": "application/json" }
  };
  const noToken = await lambdaProgress({ ...event, headers: {} });
  assert.equal(noToken.statusCode, 401);
  assert.equal(noToken.headers["www-authenticate"], "Bearer");
  assert.deepEqual(JSON.parse(noToken.body), { error: "invalid_sync_key" });
  const wrongPath = await lambdaProgress({ ...event, rawPath: "/api/progress-migration" });
  assert.equal(wrongPath.statusCode, 404);
  assert.deepEqual(JSON.parse(wrongPath.body), { error: "not_found" });
  const wrongMethod = await lambdaProgress({ ...event, requestContext: { http: { method: "TRACE" } } });
  assert.equal(wrongMethod.statusCode, 405);
  assert.equal(wrongMethod.headers.allow, "GET, PUT");
  const wrongBank = await lambdaProgress({ ...event, rawQueryString: "bank=a&bank=b" });
  assert.equal(wrongBank.statusCode, 400);
  assert.deepEqual(JSON.parse(wrongBank.body), { error: "invalid_bank" });

  const body = "ä".repeat(512 * 1024 + 1);
  for (const isBase64Encoded of [false, true]) {
    const rejected = await lambdaProgress({
      ...event,
      isBase64Encoded,
      body: isBase64Encoded ? Buffer.from(body).toString("base64") : body
    });
    assert.equal(rejected.statusCode, 413);
    assert.equal(rejected.headers["cache-control"], "no-store");
    assert.equal(rejected.isBase64Encoded, false);
    assert.deepEqual(JSON.parse(rejected.body), { error: "progress_too_large" });
  }
  assert.equal(s3.mock.callCount(), 0);
});

test("an older Netlify deploy reading a profile with exams receives 410 from Lambda while v8 reads succeed", async t => {
  useEnvironment(t, { ESHIP_S3_BUCKET: "test-bucket" });
  const bucket = mockS3Bucket(t);
  const key = "a".repeat(64);
  const objectKey = progressObjectKey(sha256(key), bank);
  const baseEvent: LambdaProgressEvent = {
    rawPath: "/api/progress",
    rawQueryString: new URLSearchParams({ bank }).toString(),
    requestContext: { http: { method: "GET" } },
    headers: { Authorization: `Bearer ${key}` }
  };

  // Without exams, older deploys (no readVersion) still read 200 unchanged.
  const withoutExams = { revision: 1, records: {} };
  bucket.objects.set(objectKey, { etag: "1", body: JSON.stringify(withoutExams) });
  const oldPlain = await lambdaProgress(baseEvent);
  assert.equal(oldPlain.statusCode, 200);
  assert.deepEqual(JSON.parse(oldPlain.body), withoutExams);

  // Once the profile stores exams, older deploys get 410 reload_after_bank_update while current v8 reads succeed.
  const withExams = {
    revision: 2,
    records: {},
    exams: [
      {
        id: "exam-1",
        completedAt: 1000,
        durationSec: 900,
        elapsedSec: 300,
        score: 1,
        total: 1,
        label: "Exam 1",
        variantMode: "original",
        items: [{ id: "Q1", signature: "sig", sample: 0, optionOrder: [0, 1, 2, 3], selected: 0, correct: true }]
      }
    ]
  };
  bucket.objects.set(objectKey, { etag: "2", body: JSON.stringify(withExams) });
  const oldWithExams = await lambdaProgress(baseEvent);
  assert.equal(oldWithExams.statusCode, 410);
  assert.deepEqual(JSON.parse(oldWithExams.body), { error: "reload_after_bank_update" });

  const currentWithExams = await lambdaProgress({ ...baseEvent, readVersion: currentProgressVersion });
  assert.equal(currentWithExams.statusCode, 200);
  assert.deepEqual(JSON.parse(currentWithExams.body), withExams);
});
