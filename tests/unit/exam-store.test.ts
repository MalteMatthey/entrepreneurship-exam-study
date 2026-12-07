import assert from "node:assert/strict";
import { test } from "node:test";
import { createBankIndex, noVariants } from "../../src/client/core/bank.ts";
import type { Variants } from "../../src/client/core/bank-schema.ts";
import { defaultExamSetupConfig } from "../../src/client/core/exam/selection.ts";
import { progressSnapshot } from "../../src/client/core/progress-data.ts";
import { defaultReviewSettings, defaultSamplingPreferences } from "../../src/client/core/records.ts";
import type { Bank, Question, ScenarioSample } from "../../src/client/core/types.ts";
import { createExamStore } from "../../src/client/state/exam-store.ts";
import type { BrowserStorage, KeyValueStore } from "../../src/client/state/ports.ts";
import { createProgressStore } from "../../src/client/state/progress-store.ts";
import { storageKeys } from "../../src/client/state/storage-keys.ts";
import { err } from "../../src/shared/decode.ts";
import { maxSavedExams, utf8ByteLength, type ExamAttempt } from "../../src/shared/exams.ts";
import { maxProgressBodyBytes } from "../../src/shared/progress.ts";
import { course, memoryStorage, question, sampleCourseLabels } from "./fakes.ts";

function makeBank(): Bank {
  const questions: Question[] = Array.from({ length: 12 }, (_, i) =>
    question(`G1-${String(i + 1)}`, { lecture: 1, kind: "generated", answer: i % 4 })
  );
  return { schemaVersion: 1, id: "exam-store-bank", revision: "rev-1", questions };
}

function createFailSwitchStore(base: KeyValueStore) {
  let failWritePattern: string | null = null;
  let failRemovePattern: string | null = null;
  const wrapped: KeyValueStore = {
    read: key => base.read(key),
    write: (key, value) =>
      failWritePattern !== null && key.endsWith(failWritePattern)
        ? err({ message: "QuotaExceededError" })
        : base.write(key, value),
    remove: key =>
      failRemovePattern !== null && key.endsWith(failRemovePattern)
        ? err({ message: "QuotaExceededError" })
        : base.remove(key),
    keys: () => base.keys()
  };
  return {
    store: wrapped,
    failWritesEndingWith: (suffix: string | null) => {
      failWritePattern = suffix;
    },
    failRemovalsEndingWith: (suffix: string | null) => {
      failRemovePattern = suffix;
    }
  };
}

function createTab(
  bank: Bank,
  storage: BrowserStorage,
  deviceKey: string,
  variants: Variants = noVariants,
  examId = "exam-1"
) {
  const keys = storageKeys("unit", bank.id);
  let now = 50_000;
  const storageSavedEvents: boolean[] = [];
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
    hooks: {
      bankConfigured() {},
      staleTab() {},
      storageSaved: saved => {
        storageSavedEvents.push(saved);
      }
    }
  });
  store.configure({ bank, custom: false, variants });

  const examStore = createExamStore({
    local: storage.local,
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
    optionalPapers: [],
    clock: { now: () => now },
    random: () => 0.5,
    createExamId: () => examId,
    onStorageSaved: saved => {
      storageSavedEvents.push(saved);
    }
  });
  return {
    store,
    examStore,
    keys: keys.profile(deviceKey, bank.id),
    advance: (ms: number) => {
      now += ms;
    },
    queued: () => queued,
    savedEvents: () => storageSavedEvents
  };
}

test("active-exam write failures do not diverge from storage, and history write failures keep the active exam", async () => {
  const bank = makeBank();
  const base = memoryStorage();
  const controllable = createFailSwitchStore(base.local);
  const tab = createTab(bank, { ...base.storage, local: controllable.store }, "a".repeat(64));

  assert.equal((await tab.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind, "ok");

  controllable.failWritesEndingWith("/active-exam");
  assert.equal((await tab.examStore.selectAnswer(1)).kind, "storage-unavailable");
  assert.equal(tab.examStore.active()?.items[0]?.selected, null);
  assert.equal(tab.savedEvents().at(-1), false);

  controllable.failWritesEndingWith(null);
  assert.equal((await tab.examStore.selectAnswer(1)).kind, "ok");

  controllable.failWritesEndingWith("/exams");
  assert.equal((await tab.examStore.submit()).kind, "storage-unavailable");
  assert.ok(tab.examStore.active() && base.local.items.has(tab.keys.activeExam));
  assert.deepEqual([tab.store.exams().length, tab.queued()], [0, 0]);

  controllable.failWritesEndingWith(null);
  assert.equal((await tab.examStore.submit()).kind, "submitted");
  assert.deepEqual([tab.examStore.active(), base.local.items.has(tab.keys.activeExam)], [null, false]);
  assert.deepEqual([tab.store.exams().length, tab.queued()], [1, 1]);
});

test("two tabs sharing storage serialize exam answers without losing updates or resurrecting submitted exams", async () => {
  const bank = makeBank();
  const base = memoryStorage();
  const deviceKey = "c".repeat(64);
  const tabA = createTab(bank, base.storage, deviceKey);
  const tabB = createTab(bank, base.storage, deviceKey);

  const started = await tabA.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 });
  assert.equal(started.kind, "ok");
  assert.ok(started.exam);
  assert.ok(tabB.examStore.reloadActive());

  // Tab B moves to question 2 and answers it; Tab A (still cached on question 1) answers question 1.
  await tabB.examStore.goTo(1);
  await tabB.examStore.selectAnswer(2);
  const tabAAnswer = await tabA.examStore.selectAnswer(3);
  assert.equal(tabAAnswer.kind, "ok");
  assert.ok(tabAAnswer.exam);
  assert.equal(tabAAnswer.exam.items[0]?.selected, 3);
  assert.equal(tabAAnswer.exam.items[1]?.selected, 2);

  // Tab B submits; Tab A (with a stale cached exam) tries to answer and must not resurrect the exam.
  const tabASnapshot = tabA.examStore.active();
  assert.ok(tabASnapshot);
  const submitted = await tabB.examStore.submit();
  assert.equal(submitted.kind, "submitted");
  const staleWrite = await tabA.examStore.selectAnswer(1, {
    examId: tabASnapshot.id,
    itemId: tabASnapshot.items[0]?.id
  });
  assert.equal(staleWrite.kind, "conflict");
  assert.equal(base.local.items.has(tabA.keys.activeExam), false);
  assert.equal(tabA.examStore.active(), null);
});

function makeHeavyExams(): ExamAttempt[] {
  const longId = "Q".repeat(120);
  const heavyItems = Array.from({ length: 180 }, (_, i) => ({
    id: `${longId}-${String(i)}`,
    signature: "s".repeat(16),
    sample: 0,
    optionOrder: [0, 1, 2, 3],
    selected: 1,
    correct: true
  }));
  return Array.from({ length: maxSavedExams }, (_, i) => ({
    id: `heavy-${String(i)}`,
    completedAt: 100_000 - i,
    durationSec: 3600,
    elapsedSec: 1200,
    score: heavyItems.length,
    total: heavyItems.length,
    label: `Heavy exam ${String(i)}`,
    variantMode: "original",
    items: heavyItems
  }));
}

test("progressSnapshot trims oldest exams to stay within maxProgressBodyBytes while keeping Study records", () => {
  const bank = makeBank();
  const indexed = createBankIndex({ bank, custom: true, variants: noVariants }, course);
  const exams = makeHeavyExams();
  assert.ok(utf8ByteLength(JSON.stringify({ revision: 1, records: {}, exams })) > maxProgressBodyBytes);

  const snap = progressSnapshot(
    {
      records: { "G1-1": { recallAttempts: 2, syncReviewedAt: 900, lastResult: "correct" } },
      reviewSettings: defaultReviewSettings,
      sampling: defaultSamplingPreferences(),
      exams
    },
    indexed
  );
  assert.ok(snap.records["G1-1"]);
  assert.ok(snap.exams && snap.exams.length > 0 && snap.exams.length < maxSavedExams);
  assert.equal(snap.exams[0]?.id, "heavy-0");
  assert.ok(utf8ByteLength(JSON.stringify({ revision: 1, ...snap })) <= maxProgressBodyBytes);
});

test("exportProgress retains all 50 saved exam attempts without applying the 1 MiB sync cap", () => {
  const bank = makeBank();
  const exams = makeHeavyExams();
  const base = memoryStorage();
  const tab = createTab(bank, base.storage, "e".repeat(64));
  for (const attempt of exams) assert.equal(tab.store.recordExam(attempt), "saved");
  assert.ok((tab.store.snapshot().exams?.length ?? 0) < maxSavedExams);
  assert.equal(tab.store.exportProgress()?.exams?.length, maxSavedExams);
});

test("failed variant download preserves saved draft and blocks Start until variants reload", async () => {
  const bank = makeBank();
  const sample: ScenarioSample = {
    id: "v2",
    stem: "Variant stem",
    options: ["A2", "B2", "C2", "D2"],
    answer: 2,
    explanation: "Variant explanation"
  };
  const variants: Variants = new Map([["G1-1", [sample, sample]]]);
  const base = memoryStorage();
  const deviceKey = "d".repeat(64);
  const tab = createTab(bank, base.storage, deviceKey, variants);

  assert.equal(
    (await tab.examStore.start({ ...defaultExamSetupConfig(), minutes: 15, variantMode: "random" })).kind,
    "ok"
  );
  assert.equal((await tab.examStore.selectAnswer(1)).kind, "ok");
  const savedBeforeReload = base.local.items.get(tab.keys.activeExam);
  assert.ok(savedBeforeReload);

  // Reload with empty variants (simulating variants_patch.json download failure).
  const offlineTab = createTab(bank, base.storage, deviceKey, noVariants);
  assert.equal(offlineTab.examStore.active(), null);
  assert.equal(offlineTab.examStore.draftBlocked(), "variants-unavailable");
  assert.equal(
    (await offlineTab.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind,
    "variants-unavailable"
  );
  assert.equal(base.local.items.get(tab.keys.activeExam), savedBeforeReload);

  // Once variants load on a later reload, the original draft and answers return intact.
  const recoveredTab = createTab(bank, base.storage, deviceKey, variants);
  assert.equal(recoveredTab.examStore.draftBlocked(), null);
  assert.equal(recoveredTab.examStore.active()?.items[0]?.selected, 1);
});

test("already-submitted drafts cannot reopen on reload or be mutated by a second tab", async () => {
  const bank = makeBank();
  const base = memoryStorage();
  const controllable = createFailSwitchStore(base.local);
  const storage: BrowserStorage = { ...base.storage, local: controllable.store };
  const deviceKey = "f".repeat(64);
  const tab = createTab(bank, storage, deviceKey);

  assert.equal((await tab.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind, "ok");
  controllable.failRemovalsEndingWith("/active-exam");
  assert.equal((await tab.examStore.submit()).kind, "submitted");
  assert.equal(base.local.items.has(tab.keys.activeExam), true);

  controllable.failRemovalsEndingWith(null);
  const reloadedTab = createTab(bank, storage, deviceKey);
  assert.equal(reloadedTab.examStore.active(), null);
  assert.equal(base.local.items.has(tab.keys.activeExam), false);

  // An already-open second tab reconciles /exams before mutating a leftover draft after another tab submits.
  const tabB = createTab(bank, storage, deviceKey, noVariants, "exam-2");
  assert.equal((await tabB.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind, "ok");
  assert.ok(reloadedTab.examStore.reloadActive());
  controllable.failRemovalsEndingWith("/active-exam");
  assert.equal((await tabB.examStore.submit()).kind, "submitted");
  controllable.failRemovalsEndingWith(null);
  assert.equal((await reloadedTab.examStore.selectAnswer(1)).kind, "conflict");
  assert.equal(base.local.items.has(tab.keys.activeExam), false);
});

test("failed exam imports report storage-unavailable instead of claiming success", async () => {
  const bank = makeBank();
  const sourceBase = memoryStorage();
  const sourceTab = createTab(bank, sourceBase.storage, "8".repeat(64));
  assert.equal((await sourceTab.examStore.start({ ...defaultExamSetupConfig(), minutes: 15 })).kind, "ok");
  assert.equal((await sourceTab.examStore.submit()).kind, "submitted");
  const backup = sourceTab.store.exportProgress();
  assert.ok(backup);

  const freshBase = memoryStorage();
  const freshSwitch = createFailSwitchStore(freshBase.local);
  const freshTab = createTab(bank, { ...freshBase.storage, local: freshSwitch.store }, "9".repeat(64));
  freshSwitch.failWritesEndingWith("/exams");
  assert.equal(freshTab.store.importProgress(backup).kind, "storage-unavailable");
  assert.equal(freshTab.store.exams().length, 0);
  assert.equal(freshTab.savedEvents().at(-1), false);
});
