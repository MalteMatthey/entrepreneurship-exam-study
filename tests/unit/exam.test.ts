import assert from "node:assert/strict";
import { test } from "node:test";
import { createBankIndex, noVariants, type BankIndex } from "../../src/client/core/bank.ts";
import { buildExamReview } from "../../src/client/core/exam/review.ts";
import {
  defaultExamSetupConfig,
  examItemSignature,
  examPoolSummary,
  examPresets,
  examQuestionCount,
  pickExamItems,
  type ExamSetupConfig
} from "../../src/client/core/exam/selection.ts";
import {
  decodeActiveExam,
  examElapsedSec,
  examRemainingSec,
  formatExamClock,
  gradeActiveExam,
  pauseActiveExam,
  resumeActiveExam
} from "../../src/client/core/exam/session.ts";
import { defaultSamplingPreferences } from "../../src/client/core/records.ts";
import type { Bank, Question, ScenarioSample } from "../../src/client/core/types.ts";
import { createExamStore } from "../../src/client/state/exam-store.ts";
import { createProgressStore } from "../../src/client/state/progress-store.ts";
import { storageKeys } from "../../src/client/state/storage-keys.ts";
import {
  decodeLocalExams,
  decodeSavedExams,
  maxElapsedSec,
  maxExamOptions,
  maxExamTimestamp,
  maxSavedExams,
  mergeExamAttempts,
  type ExamAttempt
} from "../../src/shared/exams.ts";
import { course, memoryStorage, question, sampleCourseLabels } from "./fakes.ts";

function makeExamBank(): { bank: Bank; indexed: BankIndex } {
  const questions: Question[] = [];
  for (let i = 1; i <= 12; i += 1) {
    questions.push(question(`G1-${String(i)}`, { lecture: 1, kind: "generated", answer: i % 4 }));
  }
  for (let i = 1; i <= 9; i += 1) {
    questions.push(
      question(`W25-${String(i)}`, { lecture: 2, kind: "original", paper: "W25", number: i, examPage: 1, answer: 1 })
    );
  }
  questions.push(
    question("L1-free", { lecture: 1, kind: "lecture", options: [], answer: null, selfAssess: true }),
    question("G1-ungraded", { lecture: 1, kind: "generated", answer: null, ungraded: true }),
    question("L1-17opt", {
      lecture: 1,
      kind: "lecture",
      options: Array.from({ length: maxExamOptions + 1 }, (_, i) => `Opt ${String(i)}`),
      answer: 0
    })
  );
  const bank: Bank = { schemaVersion: 1, id: "unit-bank", revision: "exam-rev", questions };
  const sampleV2: ScenarioSample = {
    id: "v2",
    stem: "Variant 2 stem",
    options: ["A2", "B2", "C2", "D2"],
    answer: 3,
    explanation: "V2 explanation"
  };
  const sampleV3: ScenarioSample = {
    id: "v3",
    stem: "Variant 3 stem",
    options: ["A3", "B3", "C3", "D3"],
    answer: 2,
    explanation: "V3 explanation"
  };
  const variants = new Map<string, readonly ScenarioSample[]>([["G1-1", [sampleV2, sampleV3]]]);
  const indexed = createBankIndex({ bank, custom: false, variants }, course);
  return { bank, indexed };
}

function makeAttempt(id: string, completedAt: number): ExamAttempt {
  return {
    id,
    completedAt,
    durationSec: 900,
    elapsedSec: 500,
    score: 1,
    total: 1,
    label: `Exam ${id}`,
    variantMode: "original",
    items: [{ id: "G1-1", signature: "sig", sample: 0, optionOrder: [0, 1, 2, 3], selected: 0, correct: true }]
  };
}

function createHarness() {
  const { bank, indexed } = makeExamBank();
  const { local, storage } = memoryStorage();
  const keys = storageKeys("unit", bank.id);
  const deviceKey = "b".repeat(64);
  let now = 10_000;
  let queued = 0;

  const { store } = createProgressStore({
    storage,
    keys,
    device: { key: () => deviceKey },
    course,
    clock: { now: () => now },
    storedCustomBank: () => null,
    report: error => {
      throw error;
    },
    hooks: { bankConfigured() {}, staleTab() {}, storageSaved() {} }
  });
  store.configure({ bank, custom: false, variants: indexed.variants });

  const examStore = createExamStore({
    local,
    exclusive: storage.exclusive,
    keys,
    device: { key: () => deviceKey },
    store,
    sync: {
      queue: () => {
        queued += 1;
      }
    },
    course: sampleCourseLabels,
    optionalPapers: ["W25"],
    clock: { now: () => now },
    random: () => 0.5,
    createExamId: () => "exam-abc"
  });
  return {
    bank,
    indexed,
    store,
    examStore,
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    queued: () => queued,
    clearActiveStorage: () => {
      local.items.delete(keys.profile(deviceKey, bank.id).activeExam);
    }
  };
}

test("exam presets enforce the 35/60 ratio and exclude free-response, >16-option, parked, and optional papers", () => {
  assert.deepEqual(
    examPresets.map(preset => [preset.minutes, preset.questionCount]),
    [
      [15, 9],
      [30, 18],
      [45, 26],
      [60, 35],
      [90, 53]
    ]
  );
  assert.equal(examQuestionCount(60), 35);

  const { indexed } = makeExamBank();
  const records = { "G1-1": { parked: true } };
  const base: ExamSetupConfig = { ...defaultExamSetupConfig(), minutes: 15 };

  const defaultPool = examPoolSummary(indexed, records, base, ["W25"]);
  assert.equal(defaultPool.available, 11);
  assert.equal(defaultPool.required, 9);
  assert.equal(defaultPool.canStart, true);
  assert.ok(!defaultPool.pool.some(q => q.id === "L1-17opt"));

  assert.equal(examPoolSummary(indexed, records, { ...base, minutes: 30 }, ["W25"]).canStart, false);
  const fullPool = examPoolSummary(indexed, records, { ...base, includeLatestExams: true, includeParked: true }, [
    "W25"
  ]);
  assert.equal(fullPool.available, 21);
});

test("selecting a single optional past exam includes it and preserves original paper order", () => {
  const { indexed } = makeExamBank();
  const config: ExamSetupConfig = { ...defaultExamSetupConfig(), minutes: 15, papers: ["W25"] };
  const summary = examPoolSummary(indexed, {}, config, ["W25"]);
  assert.equal(summary.available, 9);
  const items = pickExamItems(summary.pool, indexed, config, {
    records: {},
    sampling: defaultSamplingPreferences(),
    random: () => 0.25
  });
  assert.ok(items);
  assert.deepEqual(
    items.map(item => item.id),
    Array.from({ length: 9 }, (_, i) => `W25-${String(i + 1)}`)
  );
});

async function answerFirstRightSecondWrong(harness: ReturnType<typeof createHarness>) {
  const active = harness.examStore.active();
  assert.ok(active);
  const firstItem = active.items[0];
  const secondItem = active.items[1];
  assert.ok(firstItem && secondItem);
  const canonical = harness.indexed.byId.get(firstItem.id);
  assert.ok(canonical);
  const rightAnswer = firstItem.sample === 2 ? 3 : firstItem.sample === 3 ? 2 : (canonical.answer ?? 0);
  await harness.examStore.selectAnswer(rightAnswer);
  await harness.examStore.goTo(1);
  const secondAnswer = harness.indexed.byId.get(secondItem.id)?.answer ?? 0;
  await harness.examStore.selectAnswer((secondAnswer + 1) % 4);
}

test("timer supports pause, resume, overtime, reload persistence, and stays isolated from Study records", async () => {
  const harness = createHarness();
  const started = await harness.examStore.start({ ...defaultExamSetupConfig(), minutes: 15, variantMode: "random" });
  assert.equal(started.kind, "ok");
  assert.ok(started.exam);
  assert.equal(examRemainingSec(started.exam, harness.now()), 900);

  harness.advance(300_000);
  const paused = await harness.examStore.pause();
  assert.equal(paused.kind, "ok");
  assert.ok(paused.exam && pauseActiveExam(paused.exam, harness.now()) === paused.exam);
  harness.advance(600_000);
  assert.equal(examElapsedSec(paused.exam, harness.now()), 300);

  const resumed = await harness.examStore.resume();
  assert.equal(resumed.kind, "ok");
  assert.ok(resumed.exam && resumeActiveExam(resumed.exam, harness.now()) === resumed.exam);
  harness.advance(660_000);
  assert.equal(examRemainingSec(resumed.exam, harness.now()), -60);
  assert.equal(formatExamClock(examRemainingSec(resumed.exam, harness.now())), "+01:00");

  await answerFirstRightSecondWrong(harness);
  const reloaded = harness.examStore.reloadActive();
  assert.ok(reloaded);
  assert.equal(gradeActiveExam(reloaded, harness.indexed, harness.now()).score, 1);

  const submitted = await harness.examStore.submit();
  assert.equal(submitted.kind, "submitted");
  assert.deepEqual([submitted.attempt.score, submitted.attempt.elapsedSec, harness.queued()], [1, 960, 1]);
  assert.deepEqual(Object.keys(harness.store.study()?.records ?? {}), []);
});

test("long-running exams clamp elapsedSec to maxElapsedSec so reload and sync accept them", async () => {
  const harness = createHarness();
  const started = await harness.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 });
  assert.equal(started.kind, "ok");
  harness.advance((maxElapsedSec + 3600) * 1000);
  const submitted = await harness.examStore.submit();
  assert.equal(submitted.kind, "submitted");
  assert.equal(submitted.attempt.elapsedSec, maxElapsedSec);
  assert.ok(decodeSavedExams([submitted.attempt]));
  assert.equal(harness.store.exams().length, 1);
});

test("editing a scenario variant answer key invalidates stale active exams and degrades completed review safely", async () => {
  const harness = createHarness();
  const started = await harness.examStore.start({ ...defaultExamSetupConfig(), minutes: 15, variantMode: "random" });
  assert.equal(started.kind, "ok");
  assert.ok(started.exam);
  const variantItem = started.exam.items.find(item => item.id === "G1-1" && item.sample > 1);
  assert.ok(variantItem);
  const submitted = await harness.examStore.submit();
  assert.equal(submitted.kind, "submitted");

  const mutatedVariants = new Map<string, readonly ScenarioSample[]>([
    [
      "G1-1",
      (harness.indexed.variants.get("G1-1") ?? []).map(sample => ({
        ...sample,
        answer: (sample.answer + 1) % 4
      }))
    ]
  ]);
  const updatedBank = createBankIndex({ bank: harness.bank, custom: false, variants: mutatedVariants }, course);
  assert.equal(decodeActiveExam(started.exam, updatedBank), null);
  const review = buildExamReview(submitted.attempt, updatedBank, sampleCourseLabels, "all");
  const reviewedItem = review.items.find(item => item.id === "G1-1");
  assert.equal(reviewedItem?.available, false);
  assert.equal(review.summary.score, submitted.attempt.score);
});

test("exam history merges conflict-free with cap, round-trips export/import, and validates decoder boundaries", () => {
  const many = Array.from({ length: maxSavedExams + 5 }, (_, i) => makeAttempt(`e-${String(i)}`, 1000 + i));
  const merged = mergeExamAttempts(many.slice(0, 10), many.slice(5));
  assert.equal(merged.value.length, maxSavedExams);
  assert.equal(merged.value[0]?.id, `e-${String(maxSavedExams + 4)}`);
  assert.ok(decodeSavedExams(merged.value));
  assert.equal(decodeSavedExams([makeAttempt("dup", 1), makeAttempt("dup", 2)]), null);

  const validFiveOpt: ExamAttempt = {
    ...makeAttempt("five-opt", maxExamTimestamp),
    items: [{ id: "L1-5", signature: "sig5", sample: 0, optionOrder: [4, 2, 0, 1, 3], selected: 4, correct: true }]
  };
  assert.ok(decodeSavedExams([validFiveOpt]));
  assert.equal(decodeSavedExams([{ ...validFiveOpt, completedAt: maxExamTimestamp + 1 }]), null);
  assert.deepEqual(decodeLocalExams([{ ...validFiveOpt, completedAt: maxExamTimestamp + 1 }]), []);
  assert.equal(decodeSavedExams([{ ...validFiveOpt, score: 0 }]), null);
  assert.equal(
    decodeSavedExams([{ ...validFiveOpt, items: [{ ...validFiveOpt.items[0], selected: null, correct: true }] }]),
    null
  );

  const deviceA = createHarness();
  const deviceB = createHarness();
  assert.equal(deviceA.store.recordExam(makeAttempt("sync-1", 2000)), "saved");
  const backup = deviceA.store.exportProgress();
  assert.ok(backup);
  const imported = deviceB.store.importProgress(backup);
  assert.equal(imported.kind, "merged");
  assert.equal(imported.examsAdded, 1);
  assert.equal(deviceB.store.exams()[0]?.id, "sync-1");
});

test("adapted past-exam review omits keyPage, missing variants degrade safely, and corrupt clear stops ghost submit", async () => {
  const { bank, indexed } = makeExamBank();
  const customIndexed = createBankIndex({ bank, custom: true, variants: indexed.variants }, course);
  assert.equal(examPoolSummary(customIndexed, {}, { ...defaultExamSetupConfig(), minutes: 15 }, ["W25"]).available, 21);

  const w25Variant: ScenarioSample = {
    id: "v2",
    stem: "Adapted W25-1",
    options: ["A", "B", "C", "D"],
    answer: 2,
    explanation: "Adapted explanation"
  };
  const w25Bank = createBankIndex(
    {
      bank: { ...bank, questions: bank.questions.map(q => (q.id === "W25-1" ? { ...q, keyPage: 5 } : q)) },
      custom: false,
      variants: new Map([["W25-1", [w25Variant, w25Variant]]])
    },
    course
  );
  const canonical = w25Bank.byId.get("W25-1");
  assert.ok(canonical);
  const attempt: ExamAttempt = {
    id: "adapted-1",
    completedAt: 4000,
    durationSec: 900,
    elapsedSec: 200,
    score: 1,
    total: 1,
    label: "W25 · 1 question",
    variantMode: "study",
    items: [
      {
        id: "W25-1",
        signature: examItemSignature(canonical, w25Bank, 2),
        sample: 2,
        optionOrder: [0, 1, 2, 3],
        selected: 2,
        correct: true
      }
    ]
  };
  const review = buildExamReview(
    attempt,
    w25Bank,
    { ...sampleCourseLabels, paperNames: { W25: "Winter 2025/26" } },
    "all"
  );
  assert.match(review.items[0]?.origin ?? "", /^Adapted from/);
  assert.equal(review.items[0]?.citations?.keyPage, null);

  const withoutVariants = createBankIndex({ bank: w25Bank.bank, custom: false, variants: noVariants }, course);
  assert.equal(buildExamReview(attempt, withoutVariants, sampleCourseLabels, "all").items[0]?.available, false);

  const harness = createHarness();
  assert.equal((await harness.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind, "ok");
  harness.clearActiveStorage();
  assert.equal((await harness.examStore.submit()).kind, "conflict");
  assert.equal(harness.examStore.active(), null);
});
