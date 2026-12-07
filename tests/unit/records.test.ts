import assert from "node:assert/strict";
import { test } from "node:test";
import { createBankIndex, noVariants } from "../../src/client/core/bank.ts";
import {
  mergeProgressData,
  progressSnapshot,
  snapshotToIncoming,
  storedToIncoming,
  type ProgressData
} from "../../src/client/core/progress-data.ts";
import {
  decodeSavedReviewSettings,
  defaultReviewSettings,
  defaultSamplingPreferences,
  latestReviewSettings,
  mergeFirstRecalls,
  mergeProgressRecords,
  mergeSamplingPreferences,
  mergeStudyActivity,
  normalizeProgressRecord,
  recordedPractices
} from "../../src/client/core/records.ts";
import { markAttemptSeen, nextSchedule, recordAttempt } from "../../src/client/core/scheduling.ts";
import type { ProgressRecord } from "../../src/client/core/types.ts";
import { indexOf, question, testBank } from "./fakes.ts";

const bank = indexOf();
const signature = (id: string) => bank.signatures[id] ?? "";
const data = (records: Record<string, ProgressRecord>, reviewSettings = defaultReviewSettings): ProgressData => ({
  records,
  reviewSettings,
  sampling: defaultSamplingPreferences(),
  exams: []
});

test("the next practice counts both attempts made offline before syncing", () => {
  const day = "2026-12-01";
  const first: ProgressRecord = { firstSeen: day, practiceCount: 1, activityByDay: { [day]: { a: "new" } } };
  const second: ProgressRecord = { firstSeen: day, practiceCount: 1, activityByDay: { [day]: { b: "new" } } };
  const merged = mergeProgressRecords(first, second);
  assert.equal(recordedPractices(merged), 2);
  const next = markAttemptSeen(merged, { day, mode: "practice", now: 1, retry: false, nextAttemptId: () => "c" });
  assert.equal(next.practiceCount, 3);
  assert.equal(recordedPractices({ ...next, practiceCount: 7 }), 7);
});

test("the later review wins; on a tie, the record with more attempts", () => {
  const older = { lastReviewed: "2026-12-01", syncReviewedAt: 100, recallAttempts: 3, lastResult: "correct" as const };
  const newer = {
    lastReviewed: "2026-12-02",
    syncReviewedAt: 200,
    recallAttempts: 1,
    lastResult: "incorrect" as const
  };
  assert.equal(mergeProgressRecords(older, newer).lastResult, "incorrect");
  assert.equal(mergeProgressRecords(newer, older).lastResult, "incorrect");
  const tie = { ...newer, syncReviewedAt: 100, recallAttempts: 5, lastResult: "needs-review" as const };
  assert.equal(mergeProgressRecords(older, tie).lastResult, "needs-review");
});

test("a merge keeps the earliest first sight, the latest park, the largest counters and sticky mistakes", () => {
  const local: ProgressRecord = { firstSeen: "2026-11-20", parked: true, syncParkedAt: 50, practiceCount: 4 };
  const incoming: ProgressRecord = {
    firstSeen: "2026-11-25",
    parked: false,
    syncParkedAt: 80,
    practiceCount: 2,
    everIncorrect: true,
    reviewRequestedAt: 70
  };
  assert.deepEqual(mergeProgressRecords(local, incoming), {
    firstSeen: "2026-11-20",
    parked: false,
    syncParkedAt: 80,
    practiceCount: 4,
    reviewRequestedAt: 70,
    everIncorrect: true
  });
});

test("a same-day failure on either side resets the streak and keeps the earlier due day", () => {
  const local: ProgressRecord = { lastReviewed: "2026-12-01", recallStreak: 3, due: "2026-12-08", syncReviewedAt: 9 };
  const incoming: ProgressRecord = {
    lastReviewed: "2026-12-01",
    recallStreak: 0,
    due: "2026-12-02",
    syncReviewedAt: 5
  };
  const merged = mergeProgressRecords(local, incoming);
  assert.equal(merged.recallStreak, 0);
  assert.equal(merged.due, "2026-12-02");
});

test("merging never changes its inputs and never hands out an input object", () => {
  const local: ProgressRecord = { recallAttempts: 1, firstRecallByDay: { "2026-12-01": [5, true] } };
  const incoming: ProgressRecord = {
    recallAttempts: 2,
    syncReviewedAt: 10,
    firstRecallByDay: { "2026-12-01": [4, false] }
  };
  const before = structuredClone({ local, incoming });
  const merged = mergeProgressRecords(local, incoming);
  assert.deepEqual({ local, incoming }, before);
  assert.notEqual(mergeProgressRecords(undefined, incoming), incoming);
  merged.firstRecallByDay?.["2026-12-01"]?.splice(0, 2);
  assert.deepEqual({ local, incoming }, before);
});

test("merging the same progress twice changes nothing (sync relies on this to skip the upload)", () => {
  const incoming = snapshotToIncoming(
    {
      records: {
        Q1: {
          signature: signature("Q1"),
          record: { recallAttempts: 2, syncReviewedAt: 10, firstSeen: "2026-12-01" }
        }
      }
    },
    bank
  );
  const once = mergeProgressData(data({}), incoming);
  assert.equal(once.changed, true);
  const twice = mergeProgressData(once.data, incoming);
  assert.equal(twice.changed, false);
  assert.equal(twice.data.records, once.data.records);
});

test("only records whose question and signature match the bank are merged", () => {
  const incoming = snapshotToIncoming(
    {
      records: {
        Q1: { signature: signature("Q1"), record: { recallAttempts: 1 } },
        Q2: { signature: "stale-signature", record: { recallAttempts: 1 } },
        Q9: { signature: "unknown", record: { recallAttempts: 1 } },
        Q3: { signature: signature("Q3"), record: "not a record" }
      }
    },
    bank
  );
  const merged = mergeProgressData(data({}), incoming);
  assert.equal(merged.matched, 1);
  assert.deepEqual(Object.keys(merged.data.records), ["Q1"]);
  const stored = storedToIncoming(
    {
      records: { Q1: { recallAttempts: 1 }, Q2: { recallAttempts: 1 } },
      reviewSettings: null,
      questionSignatures: { Q1: signature("Q1"), Q2: "old" },
      bankRevision: bank.revision
    },
    bank
  );
  assert.deepEqual(
    stored.records.map(([id]) => id),
    ["Q1"]
  );
});

test("the review schedule saved last wins, and the snapshot carries it at top level once saved", () => {
  const saved = { mode: "fixed" as const, days: 5, retry: false, updatedAt: 300 };
  const incoming = snapshotToIncoming({ records: {}, reviewSettings: saved }, bank);
  const merged = mergeProgressData(data({}), incoming);
  assert.deepEqual(merged.data.reviewSettings, saved);
  assert.equal(merged.settingsChanged, true);
  const older = mergeProgressData(data({}, { ...saved, days: 9, updatedAt: 400 }), incoming);
  assert.equal(older.data.reviewSettings.days, 9);
  assert.equal(older.settingsChanged, false);
  assert.equal(progressSnapshot(data({}), bank).reviewSettings, undefined);
  assert.deepEqual(progressSnapshot(merged.data, bank).reviewSettings, saved);
});

test("the later sampling choice wins, and at the same time turning it off wins", () => {
  const current = defaultSamplingPreferences();
  const off = { enabled: false, updatedAt: 10 };
  assert.deepEqual(mergeSamplingPreferences(current, { sampling: off }).value.sampling, off);
  const on = { enabled: true, updatedAt: 10 };
  const offNow = mergeSamplingPreferences(current, { sampling: off }).value;
  assert.equal(mergeSamplingPreferences(offNow, { sampling: on }).changed, false);
  assert.equal(mergeSamplingPreferences(current, { sampling: { enabled: false, updatedAt: 0 } }).changed, false);
});

test("normalizing keeps only valid known fields and strips legacy fields", () => {
  assert.deepEqual(
    normalizeProgressRecord({
      firstSeen: "2026-02-30",
      firstSeenDay: "2026-12-01",
      stage: 3,
      due: "2026-12-03",
      recallAttempts: -1,
      recallCorrect: 1.5,
      practiceCount: 2,
      lastResult: "great",
      parked: "yes",
      activityByDay: { "2026-12-01": { "Bad Id": "new", "ok-1": "recall", "ok-2": "unknown" } },
      extra: true
    }),
    { due: "2026-12-03", practiceCount: 2, activityByDay: { "2026-12-01": { "ok-1": "recall" } } }
  );
});

test("per-day maps keep 7 days, tie first recalls toward incorrect, and review settings enforce limits symmetrically", () => {
  const days = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`2026-11-0${String(i + 1)}`, [100 + i, true]]));
  const recalls = mergeFirstRecalls(days, { "2026-11-09": [108, false] });
  assert.deepEqual(Object.keys(recalls), [
    "2026-11-03",
    "2026-11-04",
    "2026-11-05",
    "2026-11-06",
    "2026-11-07",
    "2026-11-08",
    "2026-11-09"
  ]);
  assert.deepEqual(recalls["2026-11-09"], [108, false]);
  const activity = mergeStudyActivity(
    Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`2026-11-0${String(i + 1)}`, { "a-1": "new" }]))
  );
  assert.equal(Object.keys(activity).length, 7);

  assert.equal(decodeSavedReviewSettings({ mode: "fixed", days: 366, retry: true, updatedAt: 1 }), null);
  assert.equal(decodeSavedReviewSettings({ mode: "growing", days: 22, retry: true, updatedAt: 1 }), null);
  assert.equal(decodeSavedReviewSettings({ mode: "fixed", days: 0, retry: true, updatedAt: 1 }), null);
  assert.equal(decodeSavedReviewSettings({ mode: "growing", days: 21, retry: true, updatedAt: 0 }), null);
  const a = { mode: "fixed" as const, days: 5, retry: true, updatedAt: 100 };
  const b = { mode: "growing" as const, days: 14, retry: false, updatedAt: 100 };
  assert.deepEqual(latestReviewSettings(a, b), latestReviewSettings(b, a));
});

test("merging an __proto__ question id keeps it as ordinary data on a null-prototype record map", () => {
  const merged = mergeProgressData(data({}), {
    records: [["__proto__", { recallAttempts: 1 }]],
    reviewSettings: null,
    sampling: {}
  });
  assert.equal(Object.getPrototypeOf(merged.data.records), null);
  assert.deepEqual(merged.data.records["__proto__"], { recallAttempts: 1 });
  assert.equal(({} as Record<string, unknown>)["recallAttempts"], undefined);
});

test("top-level sampling preferences round-trip on the course bank and are ignored on other banks", () => {
  const updatedSampling = {
    sampling: { enabled: false, updatedAt: 250 },
    examSamples: { enabled: true, updatedAt: 300 }
  };
  assert.equal(progressSnapshot(data({}), bank).sampling, undefined);

  const snapshot = progressSnapshot({ ...data({}), sampling: updatedSampling }, bank);
  assert.deepEqual(snapshot.sampling, updatedSampling);
  assert.deepEqual(Object.keys(snapshot.records), []);

  const roundTripped = mergeProgressData(data({}), snapshotToIncoming(snapshot, bank));
  assert.equal(roundTripped.samplingChanged, true);
  assert.deepEqual(roundTripped.data.sampling, updatedSampling);

  const foreignBank = createBankIndex(
    { bank: { ...testBank, id: "custom-bank" }, custom: true, variants: noVariants },
    { bankId: testBank.id, examDate: null }
  );
  assert.equal(progressSnapshot({ ...data({}), sampling: updatedSampling }, foreignBank).sampling, undefined);
  assert.deepEqual(snapshotToIncoming(snapshot, foreignBank).sampling, {});
});

test("every field written by recordAttempt and nextSchedule survives normalizeProgressRecord", () => {
  const plan = { day: "2026-12-01", reviewSettings: defaultReviewSettings, consolidationDay: "2026-12-20" };
  let attemptId = 0;
  const base = {
    day: "2026-12-01",
    mode: "practice" as const,
    now: 10_000,
    retry: false,
    nextAttemptId: () => `tab-${String(++attemptId)}`,
    plan
  };
  const mcq = question("Q1");
  const correct = recordAttempt(undefined, mcq, { ...base, hard: false, result: "correct" });
  assert.ok(correct);
  assert.deepEqual(normalizeProgressRecord({ ...correct }), correct);

  const incorrect = recordAttempt(correct, mcq, {
    ...base,
    day: "2026-12-02",
    now: 20_000,
    retry: true,
    plan: { ...plan, day: "2026-12-02" },
    hard: true,
    result: "incorrect"
  });
  assert.ok(incorrect);
  assert.deepEqual(normalizeProgressRecord({ ...incorrect }), incorrect);

  const rescheduled = nextSchedule(incorrect, true, { ...plan, day: "2026-12-03" });
  assert.deepEqual(normalizeProgressRecord({ ...rescheduled }), rescheduled);
});
