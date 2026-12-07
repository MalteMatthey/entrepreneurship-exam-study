import { parseJson } from "../../shared/decode.ts";
import type { ExamAttempt } from "../../shared/exams.ts";
import {
  examLabelFor,
  examPoolSummary,
  pickExamItems,
  presetForMinutes,
  type ExamSetupConfig
} from "../core/exam/selection.ts";
import {
  createActiveExam,
  decodeActiveExamState,
  goToExamIndex,
  gradeActiveExam,
  pauseActiveExam,
  resumeActiveExam,
  selectExamAnswer,
  toggleExamFlag,
  type ActiveExam
} from "../core/exam/session.ts";
import type { CourseLabels } from "../core/labels.ts";
import type { Random } from "../core/types.ts";
import type { Clock, ExclusiveRunner, KeyValueStore } from "./ports.ts";
import type { ProgressStore } from "./progress-store.ts";
import type { StorageKeys } from "./storage-keys.ts";
import type { SyncClient } from "./sync.ts";

export interface ExamStoreDeps {
  readonly local: KeyValueStore;
  readonly exclusive: ExclusiveRunner;
  readonly keys: StorageKeys;
  readonly device: { key(): string };
  readonly store: Pick<ProgressStore, "bank" | "study" | "sampling" | "exams" | "reconcile" | "recordExam" | "isStale">;
  readonly sync: Pick<SyncClient, "queue">;
  readonly course: CourseLabels;
  readonly optionalPapers: readonly string[];
  readonly clock: Pick<Clock, "now">;
  readonly random: Random;
  readonly createExamId: () => string;
  readonly report?: (error: unknown) => void;
  readonly onStorageSaved?: (saved: boolean) => void;
}

export interface ExamItemTarget {
  readonly examId?: string | undefined;
  readonly itemId?: string | undefined;
}

export type ExamWriteResult =
  | { readonly kind: "ok"; readonly exam: ActiveExam | null }
  | { readonly kind: "conflict"; readonly exam: ActiveExam | null }
  | { readonly kind: "blocked" }
  | { readonly kind: "variants-unavailable" }
  | { readonly kind: "storage-unavailable" };

export type ExamSubmitResult =
  | { readonly kind: "submitted"; readonly attempt: ExamAttempt }
  | { readonly kind: "conflict"; readonly exam: ActiveExam | null }
  | { readonly kind: "stale" }
  | { readonly kind: "invalid" }
  | { readonly kind: "storage-unavailable" };

export interface ExamStore {
  active(): ActiveExam | null;
  draftBlocked(): "variants-unavailable" | null;
  history(): readonly ExamAttempt[];
  reloadActive(): ActiveExam | null;
  start(config: ExamSetupConfig): Promise<ExamWriteResult>;
  selectAnswer(optionIndex: number, target?: ExamItemTarget): Promise<ExamWriteResult>;
  toggleFlag(target?: ExamItemTarget): Promise<ExamWriteResult>;
  goTo(index: number, examId?: string): Promise<ExamWriteResult>;
  pause(examId?: string): Promise<ExamWriteResult>;
  resume(examId?: string): Promise<ExamWriteResult>;
  abandon(examId?: string): Promise<ExamWriteResult>;
  submit(examId?: string): Promise<ExamSubmitResult>;
}

interface State {
  readonly deps: ExamStoreDeps;
  bankRevision: string | null;
  active: ActiveExam | null;
  draftBlocked: "variants-unavailable" | null;
}

type ActiveExamRead =
  | { readonly kind: "ok"; readonly exam: ActiveExam | null }
  | { readonly kind: "variants-unavailable" }
  | { readonly kind: "unreadable" };

function activeKey(deps: ExamStoreDeps): string | null {
  const bank = deps.store.bank();
  if (!bank) return null;
  return deps.keys.profile(deps.device.key(), bank.bank.id).activeExam;
}

function persistActive(deps: ExamStoreDeps, key: string, exam: ActiveExam | null): boolean {
  const result = exam === null ? deps.local.remove(key) : deps.local.write(key, JSON.stringify(exam));
  deps.onStorageSaved?.(result.ok);
  return result.ok;
}

function isAlreadySubmitted(deps: ExamStoreDeps, examId: string): boolean {
  return deps.store.exams().some(attempt => attempt.id === examId);
}

function readActiveFromStorage(deps: ExamStoreDeps, key: string): ActiveExamRead {
  const bank = deps.store.bank();
  if (!bank) return { kind: "ok", exam: null };
  const stored = deps.local.read(key);
  if (!stored.ok) return { kind: "unreadable" };
  if (stored.value === null) return { kind: "ok", exam: null };
  const parsed = parseJson(stored.value);
  if (!parsed.ok) return { kind: "ok", exam: null };
  const decoded = decodeActiveExamState(parsed.value, bank);
  if (decoded.kind === "invalid") return { kind: "ok", exam: null };
  const examId = decoded.kind === "ok" ? decoded.exam.id : decoded.id;
  deps.store.reconcile();
  if (deps.store.bank() !== bank) return { kind: "ok", exam: null };
  if (isAlreadySubmitted(deps, examId)) {
    deps.local.remove(key);
    return { kind: "ok", exam: null };
  }
  return decoded.kind === "ok" ? { kind: "ok", exam: decoded.exam } : { kind: "variants-unavailable" };
}

function refreshFromStorage(state: State, key: string): ActiveExamRead {
  const read = readActiveFromStorage(state.deps, key);
  if (read.kind === "unreadable") {
    state.deps.onStorageSaved?.(false);
    return read;
  }
  state.bankRevision = state.deps.store.bank()?.revision ?? null;
  if (read.kind === "variants-unavailable") {
    state.active = null;
    state.draftBlocked = "variants-unavailable";
    return read;
  }
  state.active = read.exam;
  state.draftBlocked = null;
  return read;
}

function reloadActive(state: State): ActiveExam | null {
  const key = activeKey(state.deps);
  if (!key) {
    state.bankRevision = null;
    state.active = null;
    state.draftBlocked = null;
    return null;
  }
  refreshFromStorage(state, key);
  return state.active;
}

function ensureLoaded(state: State): ActiveExam | null {
  const revision = state.deps.store.bank()?.revision ?? null;
  if (state.bankRevision !== revision) return reloadActive(state);
  return state.active;
}

async function withExamLock<T extends { readonly kind: string }>(
  state: State,
  fallback: T,
  action: (key: string) => T
): Promise<T | { readonly kind: "storage-unavailable" }> {
  const key = activeKey(state.deps);
  if (!key) return fallback;
  let result: T | { readonly kind: "storage-unavailable" } = fallback;
  const outcome = await state.deps.exclusive(key, () => {
    if (activeKey(state.deps) !== key) return;
    result = action(key);
  });
  if (!outcome.ok) {
    state.deps.report?.(outcome.error);
    state.deps.onStorageSaved?.(false);
    return { kind: "storage-unavailable" };
  }
  return result;
}

function matchesTarget(exam: ActiveExam | null, target: ExamItemTarget): exam is ActiveExam {
  if (!exam || target.examId === undefined || exam.id !== target.examId) return false;
  if (target.itemId !== undefined && !exam.items.some(item => item.id === target.itemId)) return false;
  return true;
}

function currentTarget(state: State, target?: ExamItemTarget): ExamItemTarget {
  const active = ensureLoaded(state);
  return {
    examId: target?.examId ?? active?.id,
    itemId: target?.itemId ?? active?.items[active.index]?.id
  };
}

function currentExamId(state: State, examId?: string): string | undefined {
  return examId ?? ensureLoaded(state)?.id;
}

function mutateLockedExam(
  state: State,
  key: string,
  target: ExamItemTarget,
  update: (exam: ActiveExam) => ActiveExam
): ExamWriteResult {
  const read = refreshFromStorage(state, key);
  if (read.kind === "unreadable") return { kind: "storage-unavailable" };
  if (read.kind === "variants-unavailable") return { kind: "variants-unavailable" };
  if (!matchesTarget(read.exam, target)) return { kind: "conflict", exam: read.exam };
  const next = update(read.exam);
  if (next === read.exam) return { kind: "ok", exam: read.exam };
  if (!persistActive(state.deps, key, next)) return { kind: "storage-unavailable" };
  state.active = next;
  return { kind: "ok", exam: next };
}

function startLockedExam(state: State, key: string, config: ExamSetupConfig): ExamWriteResult {
  const { deps } = state;
  const read = refreshFromStorage(state, key);
  if (read.kind === "unreadable") return { kind: "storage-unavailable" };
  if (read.kind === "variants-unavailable") return { kind: "variants-unavailable" };
  if (read.exam) return { kind: "conflict", exam: read.exam };
  const bank = deps.store.bank();
  const study = deps.store.study();
  if (!bank || !study || deps.store.isStale()) return { kind: "blocked" };
  const { pool, canStart } = examPoolSummary(bank, study.records, config, deps.optionalPapers);
  if (!canStart) return { kind: "blocked" };
  const items = pickExamItems(pool, bank, config, {
    records: study.records,
    sampling: deps.store.sampling(),
    random: deps.random
  });
  if (!items) return { kind: "blocked" };
  const preset = presetForMinutes(config.minutes);
  const exam = createActiveExam({
    id: deps.createExamId(),
    bankRevision: bank.revision,
    label: examLabelFor(config, deps.course, items.length),
    variantMode: config.variantMode,
    durationSec: preset.durationSec,
    now: deps.clock.now(),
    items
  });
  if (!persistActive(deps, key, exam)) return { kind: "storage-unavailable" };
  state.bankRevision = bank.revision;
  state.active = exam;
  return { kind: "ok", exam };
}

function abandonLockedExam(state: State, key: string, examId: string | undefined): ExamWriteResult {
  const read = refreshFromStorage(state, key);
  if (read.kind === "unreadable") return { kind: "storage-unavailable" };
  if (read.kind === "variants-unavailable") return { kind: "variants-unavailable" };
  if (!matchesTarget(read.exam, { examId })) return { kind: "conflict", exam: read.exam };
  if (!persistActive(state.deps, key, null)) return { kind: "storage-unavailable" };
  state.active = null;
  return { kind: "ok", exam: null };
}

function submitLockedExam(state: State, key: string, examId: string | undefined): ExamSubmitResult {
  const { deps } = state;
  const read = refreshFromStorage(state, key);
  if (read.kind === "unreadable") return { kind: "storage-unavailable" };
  if (read.kind === "variants-unavailable") return { kind: "conflict", exam: null };
  const bank = deps.store.bank();
  if (!bank) return { kind: "stale" };
  if (!matchesTarget(read.exam, { examId })) return { kind: "conflict", exam: read.exam };
  const attempt = gradeActiveExam(read.exam, bank, deps.clock.now());
  const saved = deps.store.recordExam(attempt);
  if (saved !== "saved") return { kind: saved };
  persistActive(deps, key, null);
  state.active = null;
  deps.sync.queue();
  return { kind: "submitted", attempt };
}

export function createExamStore(deps: ExamStoreDeps): ExamStore {
  const state: State = { deps, bankRevision: null, active: null, draftBlocked: null };
  return {
    active: () => ensureLoaded(state),
    draftBlocked: () => {
      ensureLoaded(state);
      return state.draftBlocked;
    },
    history: () => deps.store.exams(),
    reloadActive: () => reloadActive(state),
    start: config => withExamLock(state, { kind: "blocked" }, key => startLockedExam(state, key, config)),
    selectAnswer: (optionIndex, target) => {
      const resolved = currentTarget(state, target);
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        mutateLockedExam(state, key, resolved, exam => selectExamAnswer(exam, optionIndex, resolved.itemId))
      );
    },
    toggleFlag: target => {
      const resolved = currentTarget(state, target);
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        mutateLockedExam(state, key, resolved, exam => toggleExamFlag(exam, resolved.itemId))
      );
    },
    goTo: (index, examId) => {
      const resolved = { examId: currentExamId(state, examId) };
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        mutateLockedExam(state, key, resolved, exam => goToExamIndex(exam, index))
      );
    },
    pause: examId => {
      const resolved = { examId: currentExamId(state, examId) };
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        mutateLockedExam(state, key, resolved, exam => pauseActiveExam(exam, deps.clock.now()))
      );
    },
    resume: examId => {
      const resolved = { examId: currentExamId(state, examId) };
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        mutateLockedExam(state, key, resolved, exam => resumeActiveExam(exam, deps.clock.now()))
      );
    },
    abandon: examId => {
      const resolved = currentExamId(state, examId);
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        abandonLockedExam(state, key, resolved)
      );
    },
    submit: examId => {
      const resolved = currentExamId(state, examId);
      return withExamLock(state, { kind: "conflict", exam: state.active }, key =>
        submitLockedExam(state, key, resolved)
      );
    }
  };
}
