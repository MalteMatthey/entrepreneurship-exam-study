import assert from "node:assert/strict";
import test from "node:test";
import { createInProcessUpstream, createLocalProgressApi } from "../../src/server/progress/local.ts";
import { createMemoryProgressStore } from "../../src/server/progress/memory-store.ts";
import { createProgressProxy, type UpstreamRequest } from "../../src/server/progress/proxy.ts";
import { currentProgressVersion } from "../../src/shared/progress.ts";
import {
  bankId,
  bankRevision,
  newKey,
  oversizedBody,
  readProgress,
  sha256,
  storedProfile,
  studyClient
} from "./support.ts";

const signal = new AbortController().signal;
const records = { "W23-24": { signature: "v1", record: { recallAttempts: 1 } } };

function setup() {
  const store = createMemoryProgressStore();
  const key = newKey();
  const api = createProgressProxy(createInProcessUpstream(store));
  const profile = storedProfile(key);
  return { store, key, slot: (bank: string = bankId) => ({ profile, bank }), api };
}

test("reads return the stored progress unchanged to every app version and bank revision", async () => {
  const { store, key, slot, api } = setup();
  const stored = {
    revision: 1,
    records: {
      "G1-10": { signature: "outdated", record: { recallAttempts: 2, practiceCount: 3, lastResult: "incorrect" } },
      "W23-24": {
        signature: "v1",
        record: {
          everIncorrect: true,
          firstRecallByDay: { "2026-12-02": [1796217600000, false] },
          activityByDay: { "2026-12-02": { a: "recall" } }
        }
      }
    }
  };
  assert.equal(await store.write(slot(), 0, JSON.stringify(stored), signal), true);
  const olderApps: Record<string, string>[] = [
    { progressVersion: "2", bankRevision: "outdated" },
    { progressVersion: "7" },
    { progressVersion: "9" }
  ];
  for (const query of olderApps) {
    assert.deepEqual(await readProgress(await studyClient(api, key, query)()), stored);
  }
  assert.deepEqual(await store.read(slot(), signal), stored);
});

test("stale-version reads return 410 once a profile stores exams so older tabs reload", async () => {
  const { store, key, slot, api } = setup();
  const withExams = {
    revision: 2,
    records,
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
        items: [{ id: "W23-24", signature: "v1", sample: 0, optionOrder: [0, 1, 2, 3], selected: 0, correct: true }]
      }
    ]
  };
  assert.equal(await store.write(slot(), 0, JSON.stringify(withExams), signal), true);

  for (const query of [{ progressVersion: "7" }, { progressVersion: "" }]) {
    const stale = await studyClient(api, key, query)();
    assert.equal(stale.status, 410);
    assert.equal(stale.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await stale.json(), { error: "reload_after_bank_update" });
  }
  assert.deepEqual(await readProgress(await studyClient(api, key)()), withExams);
});

test("saves on any bank need the current protocol and app release", async () => {
  const { store, key, slot, api } = setup();
  const olderApps: Record<string, string>[] = [
    { progressVersion: "7" },
    { progressVersion: "" },
    { bankRevision: "outdated" },
    { bank: "Other Bank", progressVersion: "7" },
    { bank: "Other Bank", bankRevision: "outdated" }
  ];
  for (const query of olderApps) {
    const outdated = await studyClient(api, key, query)({ revision: 0, records });
    assert.equal(outdated.status, 410);
    assert.equal(outdated.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(await outdated.json(), { error: "reload_after_bank_update" });
  }
  assert.equal(await store.read(slot(), signal), null);
  assert.equal(await store.read(slot("Other Bank"), signal), null);

  const otherBank = studyClient(api, key, { bank: "Other Bank" });
  assert.deepEqual(await readProgress(await otherBank({ revision: 0, records })), { revision: 1, records });
  assert.deepEqual(await store.read(slot("Other Bank"), signal), { revision: 1, records });
});

/** A proxy whose upstream records each request and answers with `answer`. */
function recordingProxy(answer: () => Promise<Response>) {
  const requests: UpstreamRequest[] = [];
  const errors: unknown[] = [];
  const upstream = (request: UpstreamRequest) => {
    requests.push(request);
    return answer();
  };
  return { requests, errors, api: createProgressProxy(upstream, { onError: error => errors.push(error) }) };
}

const unreachable = () => Promise.reject(new Error("unreachable"));

test("rejects malformed requests before contacting the upstream", async () => {
  const { requests, errors, api } = recordingProxy(unreachable);
  const key = newKey();
  // The current app's GET, changed by `init`.
  const send = (init: RequestInit) => studyClient(request => api(new Request(request, init)), key)();

  const wrongMethod = await send({ method: "DELETE" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get("Allow"), "GET, PUT");
  for (const authorization of [
    "",
    `Basic ${key}`,
    `bearer ${key}`,
    `Bearer ${key.slice(1)}`,
    `Bearer ${key.toUpperCase()}`
  ]) {
    const unauthorized = await send({ headers: { Authorization: authorization } });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("WWW-Authenticate"), "Bearer");
    assert.deepEqual(await unauthorized.json(), { error: "invalid_sync_key" });
  }
  const oversized = await send({ method: "PUT", body: oversizedBody(), duplex: "half" });
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "progress_too_large" });
  assert.deepEqual([requests.length, errors.length], [0, 0]);
});

test("reports every outage to onError, then answers 503", async () => {
  const brokenBody = new ReadableStream({
    pull(controller) {
      controller.error(new Error("connection reset"));
    }
  });
  const html = () => Promise.resolve(new Response("<html>", { headers: { "Content-Type": "text/html" } }));
  const ok = () => Promise.resolve(Response.json({ revision: 0, records: {} }));
  for (const [answer, init, reported] of [
    [unreachable, {}, "unreachable"],
    [unreachable, { method: "PUT", body: "{}" }, "unreachable"],
    [html, {}, "Invalid progress response"],
    [ok, { method: "PUT", body: brokenBody, duplex: "half" }, "connection reset"]
  ] as const) {
    const { errors, api } = recordingProxy(answer);
    const response = await studyClient(request => api(new Request(request, init)), newKey())();
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "progress_unavailable" });
    assert.deepEqual(
      errors.map(error => (error instanceof Error ? error.message : error)),
      [reported]
    );
  }
});

test("forwards only the bank under a derived key and relays a safe subset of the answer", async () => {
  const { requests, api } = recordingProxy(() =>
    Promise.resolve(
      Response.json(
        { error: "progress_unavailable" },
        { status: 503, headers: { "Retry-After": "30", "Set-Cookie": "session=1", "X-Upstream": "lambda" } }
      )
    )
  );
  const key = newKey();
  const query = `bank=a&bank=b&progressVersion=${currentProgressVersion}&bankRevision=${bankRevision}&ignored=1`;
  const url = `https://study.example/api/progress?${query}`;
  const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  const body = new TextEncoder().encode("x");
  const relayed = await api(new Request(url, { method: "PUT", headers, body }));
  assert.equal(relayed.status, 503);
  assert.deepEqual(Object.fromEntries(relayed.headers), {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff"
  });
  const [forwarded] = requests;
  assert.ok(forwarded);
  assert.equal(forwarded.method, "PUT");
  assert.equal(forwarded.query, "bank=a&bank=b");
  assert.deepEqual(forwarded.headers, { ...headers, Authorization: `Bearer ${sha256(`study-progress-v2:${key}`)}` });
  assert.equal(new TextDecoder().decode(forwarded.body), "x");
});

test("forwards Content-Type only from a PUT that sent one, so the API still refuses a save without it", async () => {
  const { requests, api } = recordingProxy(() => Promise.resolve(Response.json({})));
  const key = newKey();
  // A byte body, unlike a string, gets no Content-Type of its own.
  const body = new TextEncoder().encode(JSON.stringify({ revision: 0, records }));
  const send = (method: string, headers: Record<string, string>) =>
    studyClient(
      request =>
        api(
          new Request(request, {
            method,
            headers: { ...headers, Authorization: `Bearer ${key}` },
            ...(method === "PUT" && { body })
          })
        ),
      key
    )();
  await send("PUT", { "Content-Type": "text/plain" });
  await send("PUT", {});
  await send("GET", { "Content-Type": "application/json" });
  assert.deepEqual(
    requests.map(request => request.headers["Content-Type"]),
    ["text/plain", undefined, undefined]
  );

  const local = createLocalProgressApi();
  const untyped = await local(
    new Request(
      `https://study.example/api/progress?${new URLSearchParams({ bank: bankId, bankRevision, progressVersion: currentProgressVersion }).toString()}`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${key}` },
        body
      }
    )
  );
  assert.equal(untyped.status, 415);
  assert.deepEqual(await untyped.json(), { error: "expected_json" });
});

test("the local progress API stands in for Netlify, Lambda and S3", async () => {
  const api = createLocalProgressApi();
  const sync = studyClient(
    request => api(new Request(request.url.replace("https://study.example", "http://localhost:5173"), request)),
    newKey()
  );
  assert.deepEqual(await readProgress(await sync()), { revision: 0, records: {} });
  assert.deepEqual(await readProgress(await sync({ revision: 0, records })), { revision: 1, records });
  const conflict = await sync({ revision: 0, records: {} });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "revision_conflict" });
  assert.deepEqual(await readProgress(await sync()), { revision: 1, records });
  assert.equal((await studyClient(api, newKey())({ revision: 1, records })).status, 409);
});
