import assert from "node:assert/strict";
import test from "node:test";
import { handleProgress, parseSavedProgress, type ProgressStore } from "../../src/server/progress/api.ts";
import { createMemoryProgressStore } from "../../src/server/progress/memory-store.ts";
import { bank, newKey, oversizedBody, readProgress, recordingStore, sha256 } from "./support.ts";

const records = { "S23-1": { signature: "question-v1", record: { recallAttempts: 1, parked: true } } };

interface Options {
  method?: string;
  token?: string | null;
  bankId?: string | null;
  body?: unknown;
  headers?: Record<string, string>;
}

function buildHeaders(token: string | null, hasBody: boolean, headers: Record<string, string>): Headers {
  const requestHeaders = new Headers(headers);
  if (token !== null) requestHeaders.set("Authorization", `Bearer ${token}`);
  if (hasBody && !requestHeaders.has("Content-Type")) requestHeaders.set("Content-Type", "application/json");
  return requestHeaders;
}

function encodeBody(body: unknown): RequestInit["body"] {
  if (body === undefined) return undefined;
  if (typeof body === "string" || body instanceof ReadableStream || body instanceof Uint8Array) return body;
  return JSON.stringify(body);
}

function setup() {
  const { store, saved } = recordingStore();
  const key = newKey();
  function progress({ method = "GET", token = key, bankId = bank, body, headers = {} }: Options = {}) {
    const url = new URL("https://progress.invalid/api/progress");
    if (bankId !== null) url.searchParams.set("bank", bankId);
    const requestBody = encodeBody(body);
    const init: RequestInit = { method, headers: buildHeaders(token, body !== undefined, headers) };
    if (requestBody !== undefined) Object.assign(init, { body: requestBody, duplex: "half" });
    return handleProgress(new Request(url, init), store);
  }
  return { key, saved, progress };
}

test("saves progress under the hashed key and isolates profiles and banks", async () => {
  const { key, saved, progress } = setup();
  const initial = await progress();
  assert.equal(initial.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await initial.json(), { revision: 0, records: {} });
  assert.equal(saved.length, 0);

  const created = await progress({ method: "PUT", body: { revision: 0, records } });
  assert.deepEqual(await created.json(), { revision: 1, records });
  assert.deepEqual(saved, [{ profile: sha256(key), bank }]);

  for (const options of [{ bankId: "Other Bank" }, { token: newKey() }]) {
    assert.deepEqual(await (await progress(options)).json(), { revision: 0, records: {} });
    assert.equal((await progress({ ...options, method: "PUT", body: { revision: 1, records } })).status, 409);
  }
  assert.deepEqual(await (await progress()).json(), { revision: 1, records });
});

test("accepts at most one writer from each revision and leaves stale writes unapplied", async () => {
  const { progress } = setup();
  const recordB = { "question A": { signature: "v1", record: { parked: false } } };
  for (const revision of [0, 1]) {
    const results = await Promise.all(
      [records, recordB].map(records => progress({ method: "PUT", body: { revision, records } }))
    );
    assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
    const winner = results.find(response => response.ok);
    assert.ok(winner);
    const saved = await readProgress(winner);
    assert.equal(saved.revision, revision + 1);
    assert.deepEqual(await (await progress()).json(), saved);
  }
  assert.equal((await progress({ method: "PUT", body: { revision: 0, records: {} } })).status, 409);
  assert.equal((await readProgress(await progress())).revision, 2);
});

test("validates the request and bounds a chunked body without Content-Length", async () => {
  const { saved, progress } = setup();
  const unauthorized = await progress({ token: null });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get("WWW-Authenticate"), "Bearer");
  assert.deepEqual(await unauthorized.json(), { error: "invalid_sync_key" });
  assert.equal((await progress({ token: "A".repeat(64) })).status, 401);
  assert.equal((await progress({ bankId: null })).status, 400);
  assert.equal((await progress({ bankId: "x".repeat(257) })).status, 400);
  const wrongMethod = await progress({ method: "POST" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET, PUT");
  const text = await progress({ method: "PUT", body: "{}", headers: { "Content-Type": "text/plain" } });
  assert.equal(text.status, 415);
  assert.deepEqual(await text.json(), { error: "expected_json" });
  for (const body of [
    "{",
    { revision: -1, records },
    { revision: 0, records: [] },
    { revision: 0, records: { "S23-1": { signature: "", record: {} } } },
    '{"revision":0,"records":{"__proto__":{"signature":"valid","record":{}}}}'
  ]) {
    const invalid = await progress({ method: "PUT", body });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: "invalid_progress" });
  }
  const oversized = await progress({ method: "PUT", body: oversizedBody() });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(await oversized.json(), { error: "progress_too_large" });
  assert.equal(saved.length, 0);
});

test("bounds the stored records after normalising the JSON", async () => {
  const { saved, progress } = setup();
  // Each 6-byte "1e300," is stored as the 7-byte "1e+300,".
  const values = Array.from({ length: 160_000 }, () => "1e300").join(",");
  const body = `{"revision":0,"records":{"Q1":{"signature":"v1","record":{"values":[${values}]}}}}`;
  assert.ok(body.length < 1024 * 1024);
  assert.equal((await progress({ method: "PUT", body })).status, 413);
  assert.equal(saved.length, 0);
});

test("rejects banks whose storage key would exceed the S3 limit", async () => {
  const { progress } = setup();
  const largest = "€".repeat(236);
  assert.equal((await progress({ bankId: largest, method: "PUT", body: { revision: 0, records } })).status, 200);
  for (const bankId of ["€".repeat(237), "€".repeat(256)]) {
    for (const method of ["GET", "PUT"]) {
      const response = await progress({
        bankId,
        method,
        body: method === "PUT" ? { revision: 0, records } : undefined
      });
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: "invalid_bank" });
    }
  }
});

test("reports an unavailable store to onError and answers 503 without the failure", async () => {
  const failing: ProgressStore = {
    read: () => Promise.reject(new Error("storage is down")),
    write: () => Promise.reject(new Error("storage is down"))
  };
  const request = (method: string) =>
    new Request(`https://progress.invalid/api/progress?bank=${encodeURIComponent(bank)}`, {
      method,
      headers: { Authorization: `Bearer ${newKey()}`, "Content-Type": "application/json" },
      ...(method === "PUT" && { body: JSON.stringify({ revision: 0, records }) })
    });
  for (const method of ["GET", "PUT"]) {
    const errors: unknown[] = [];
    const response = await handleProgress(request(method), failing, error => errors.push(error));
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
    assert.deepEqual(await response.json(), { error: "progress_unavailable" });
    assert.deepEqual(errors, [new Error("storage is down")]);
  }
});

test("answers 503, not 400, when the request body fails to read", async () => {
  const { store } = recordingStore();
  const errors: unknown[] = [];
  const body = new ReadableStream({
    pull(controller) {
      controller.error(new Error("connection reset"));
    }
  });
  const response = await handleProgress(
    new Request(`https://progress.invalid/api/progress?bank=${encodeURIComponent(bank)}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${newKey()}`, "Content-Type": "application/json" },
      body,
      duplex: "half"
    }),
    store,
    error => errors.push(error)
  );
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "progress_unavailable" });
  assert.deepEqual(errors, [new Error("connection reset")]);
});

test("reports a corrupt saved document without quoting it", async () => {
  const errors: unknown[] = [];
  const corrupt: ProgressStore = {
    ...createMemoryProgressStore(),
    read: () => Promise.resolve().then(() => parseSavedProgress('{"records": private'))
  };
  const response = await handleProgress(
    new Request(`https://progress.invalid/api/progress?bank=${encodeURIComponent(bank)}`, {
      headers: { Authorization: `Bearer ${newKey()}` }
    }),
    corrupt,
    error => errors.push(error)
  );
  assert.equal(response.status, 503);
  assert.deepEqual(errors, [new Error("Saved progress is not valid JSON")]);
});

async function expectError(response: Promise<Response>, status: number, error: string): Promise<void> {
  const answer = await response;
  assert.equal(answer.status, status);
  assert.deepEqual(await answer.json(), { error });
}

test("accepts at most 4096 records and signatures of at most 1024 characters", async () => {
  const { progress } = setup();
  const records = (count: number, signature = "v1") =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`Q${String(index)}`, { signature, record: {} }]));
  const save = (revision: number, records: Record<string, unknown>) =>
    progress({ method: "PUT", body: { revision, records } });

  await expectError(save(0, records(4097)), 400, "invalid_progress");
  assert.equal((await readProgress(await save(0, records(4096)))).revision, 1);
  await expectError(save(1, records(1, "s".repeat(1025))), 400, "invalid_progress");
  assert.deepEqual(await readProgress(await save(1, records(1, "s".repeat(1024)))), {
    revision: 2,
    records: records(1, "s".repeat(1024))
  });
});

test("rejects ids with control or lone surrogate characters and accepts other Unicode", async () => {
  const { saved, progress } = setup();
  const save = (id: string) =>
    progress({ method: "PUT", body: { revision: 0, records: { [id]: { signature: "v1", record: {} } } } });
  for (const id of ["Q\u0000", "Q\u007f", "Q\u0085", "Q\ud800", "\udc00Q", " \t", "x".repeat(257), "constructor"]) {
    await expectError(save(id), 400, "invalid_progress");
  }
  for (const bankId of ["bank\u0001", "bank\u009f"]) {
    await expectError(progress({ bankId }), 400, "invalid_bank");
  }
  assert.equal(saved.length, 0);
  assert.equal((await save(`${"x".repeat(254)}📝`)).status, 200);
});

test("rejects progress with extra keys, @study pseudo-records, or invalid top-level settings, and saves valid v7 settings", async () => {
  const { saved, progress } = setup();
  const entry = { signature: "v1", record: {} };
  const validSettings = { updatedAt: 500, mode: "fixed", days: 7, retry: false };
  const validSampling = {
    examSamples: { updatedAt: 0, enabled: true },
    sampling: { updatedAt: 600, enabled: false }
  };
  for (const body of [
    { revision: 0, records: { Q1: entry }, extra: true },
    { revision: 0, records: { Q1: { ...entry, extra: true } } },
    { revision: 0, records: { Q1: { signature: "v1" } } },
    { revision: 0, records: { "@study/review-settings": entry } },
    { revision: 0, records: {}, reviewSettings: { ...validSettings, updatedAt: 0 } },
    { revision: 0, records: {}, reviewSettings: { ...validSettings, extra: 1 } },
    { revision: 0, records: {}, sampling: { sampling: { enabled: true, updatedAt: 1 } } }
  ]) {
    await expectError(progress({ method: "PUT", body }), 400, "invalid_progress");
  }
  assert.equal(saved.length, 0);
  const put = await progress({
    method: "PUT",
    body: { sampling: validSampling, reviewSettings: validSettings, records: { Q1: entry }, revision: 0 }
  });
  const documentJson = JSON.stringify({
    revision: 1,
    records: { Q1: entry },
    reviewSettings: validSettings,
    sampling: validSampling
  });
  assert.equal(put.status, 200);
  assert.equal(await put.text(), documentJson);
  assert.equal(await (await progress()).text(), documentJson);
});

test("rejects revisions whose successor is not a safe integer", async () => {
  const { progress } = setup();
  const save = (revision: unknown) => progress({ method: "PUT", body: { revision, records } });
  for (const revision of [Number.MAX_SAFE_INTEGER, 1.5, "0", null]) {
    await expectError(save(revision), 400, "invalid_progress");
  }
  // The largest allowed revision passes validation and only conflicts with the empty store.
  await expectError(save(Number.MAX_SAFE_INTEGER - 1), 409, "revision_conflict");
});

test("rejects invalid UTF-8 instead of replacing it", async () => {
  const { saved, progress } = setup();
  const utf8 = new TextEncoder();
  const body = new Uint8Array([
    ...utf8.encode('{"revision":0,"records":{"Q'),
    0xff,
    ...utf8.encode('":{"signature":"v1","record":{}}}}')
  ]);
  await expectError(progress({ method: "PUT", body }), 400, "invalid_progress");
  assert.equal(saved.length, 0);
});

test("rejects a declared Content-Length above 1 MiB before reading the body", async () => {
  const { progress } = setup();
  let reads = 0;
  const body = (json: string) =>
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          reads += 1;
          controller.enqueue(new TextEncoder().encode(json));
          controller.close();
        }
      },
      { highWaterMark: 0 }
    );
  const save = (length: number) =>
    progress({
      method: "PUT",
      body: body(JSON.stringify({ revision: 0, records })),
      headers: { "Content-Type": "application/json", "Content-Length": String(length) }
    });
  await expectError(save(1024 * 1024 + 1), 413, "progress_too_large");
  assert.equal(reads, 0);
  assert.equal((await save(1024 * 1024)).status, 200);
  assert.equal(reads, 1);
});

test("preserves valid exam history and rejects malformed exam payloads", async () => {
  const { progress } = setup();
  const exam = {
    id: "exam-1",
    completedAt: 1_796_217_600_000,
    durationSec: 900,
    elapsedSec: 600,
    score: 1,
    total: 1,
    label: "Summer 2024 · 1 question",
    variantMode: "original",
    items: [{ id: "S23-1", signature: "v1", sample: 0, optionOrder: [0, 1, 2, 3], selected: 0, correct: true }]
  };
  const saved = await progress({ method: "PUT", body: { revision: 0, records: {}, exams: [exam] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { revision: 1, records: {}, exams: [exam] });
  assert.deepEqual(await (await progress()).json(), { revision: 1, records: {}, exams: [exam] });
  for (const bad of [[{ ...exam, score: 2 }], [exam, exam], [{ ...exam, items: [] }], "not-array"]) {
    await expectError(
      progress({ method: "PUT", body: { revision: 1, records: {}, exams: bad } }),
      400,
      "invalid_progress"
    );
  }
});
