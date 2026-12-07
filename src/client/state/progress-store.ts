import { decodeExamAttempt, type ExamAttempt } from "../../shared/exams.ts";
import { createBankIndex, noVariants, type BankIndex, type BankSource, type CourseBank } from "../core/bank.ts";
import { bankIdentity } from "../core/fingerprint.ts";
import {
  decodeProgressFile,
  progressSnapshot,
  storedProgressText,
  storedToIncoming,
  type ProgressFile,
  type ProgressSnapshot,
  type RemoteProgress,
  type StoredProgress
} from "../core/progress-data.ts";
import { decodeSavedReviewSettings, defaultSamplingPreferences, nextStamp } from "../core/records.ts";
import type { Bank, DeepReadonly, Mode, ReviewSettings, SamplingPreferences, StudyState } from "../core/types.ts";
import { tabViewText } from "../core/view-state.ts";
import { beginCorruptRecovery, type CorruptRecovery, type RecoveryTarget } from "./corrupt-recovery.ts";
import {
  commitLockedProgress,
  commitProgress,
  loadProgress,
  mergeRemoteTarget,
  readProgress,
  saveLocalExam,
  saveLocalSampling,
  syncLocalSidecars,
  writeTabState,
  type LoadReport,
  type PersistState,
  type PersistStatus,
  type StoredRead
} from "./local-progress.ts";
import type { BrowserStorage, Clock } from "./ports.ts";
import { createSaveQueue, type SaveQueue } from "./save-queue.ts";
import type { StorageKeys } from "./storage-keys.ts";

export interface StoreHooks {
  bankConfigured(bank: BankIndex, report: LoadReport): void;
  staleTab(): void;
  storageSaved(saved: boolean): void;
  corruptStorage?(message: string): void;
  corruptStorageCleared?(): void;
}

export interface ProgressStoreDeps {
  readonly storage: BrowserStorage;
  readonly keys: StorageKeys;
  readonly device: { key(): string };
  readonly course: CourseBank;
  readonly clock: Pick<Clock, "now">;
  storedCustomBank(): Bank | null;
  readonly report: (error: unknown) => void;
  readonly hooks: StoreHooks;
}

export type ReconcileResult = "same" | "merged" | "reconfigured" | "stale";

export interface MergeSummary {
  readonly changed: boolean;
  readonly matched: number;
  readonly settingsChanged: boolean;
  readonly examsAdded: number;
}

export type ImportResult =
  | { readonly kind: "wrong-file" }
  | { readonly kind: "stale" }
  | { readonly kind: "storage-unavailable" }
  | ({ readonly kind: "merged" } & MergeSummary);

export type ReviewSettingsResult = "saved" | "stale" | "invalid";
export type SamplingResult = "saved" | "stale" | "unavailable";
export type ExamRecordResult = "saved" | "stale" | "invalid" | "storage-unavailable";

export interface ProgressStore {
  bank(): BankIndex | null;
  study(): DeepReadonly<StudyState> | null;
  sampling(): SamplingPreferences;
  exams(): readonly ExamAttempt[];
  persistStatus(): PersistStatus;
  isStale(): boolean;
  configure(source: BankSource, initialMode?: Mode): void;
  reconcile(): ReconcileResult;
  requireBankRecovery(): void;
  mergeRemote(remote: RemoteProgress): MergeSummary;
  beginCorruptRecovery(): CorruptRecovery | null;
  snapshot(): ProgressSnapshot;
  exportProgress(): ProgressFile | null;
  importProgress(value: unknown): ImportResult;
  saveReviewSettings(choice: Omit<ReviewSettings, "updatedAt">): ReviewSettingsResult;
  setSampling(name: keyof SamplingPreferences, enabled: boolean): SamplingResult;
  recordExam(attempt: ExamAttempt): ExamRecordResult;
}

export interface StudySessionStore {
  edit<T>(update: (study: StudyState) => T): T | undefined;
  save(): void;
}

interface Active extends RecoveryTarget {
  readonly queue: SaveQueue;
}

const unchanged: MergeSummary = { changed: false, matched: 0, settingsChanged: false, examsAdded: 0 };

interface Store {
  readonly deps: ProgressStoreDeps;
  active: Active | null;
}

function reportCorrupt({ deps }: Store, target: Active, text: string, message: string): void {
  const alreadyReported = target.persist.kind === "corrupt-storage" && target.persist.text === text;
  target.persist = { kind: "corrupt-storage", text, message };
  if (!alreadyReported) deps.hooks.corruptStorage?.(message);
}

function matchesStoredText(persist: PersistState, text: string | null): boolean {
  return persist.kind === "ok" && persist.text === text;
}

function writeLocked(store: Store, target: Active): PersistStatus | null {
  const outcome = commitLockedProgress(
    store.deps.storage,
    target.keys,
    target.bank,
    target.persist,
    stored => {
      commitProgress(target, storedToIncoming(stored, target.bank));
    },
    () => storedProgressText(target.study, target.bank)
  );
  if (outcome.kind === "stale") return null;
  if (outcome.kind === "corrupt") {
    reportCorrupt(store, target, outcome.text, outcome.message);
    return "corrupt-storage";
  }
  target.persist = outcome.kind === "ok" ? { kind: "ok", text: outcome.text } : { kind: "storage-unavailable" };
  return target.persist.kind;
}

function saveLocked(store: Store, target: Active): void {
  if (target !== store.active || target.stale) return;
  const status = writeLocked(store, target);
  if (status === null) return;
  store.deps.hooks.storageSaved(status !== "storage-unavailable");
}

function save({ deps, active: target }: Store, scope: "progress" | "study"): void {
  if (!target || target.stale) return;
  const text = storedProgressText(target.study, target.bank);
  const needsSave = !matchesStoredText(target.persist, text);
  const view = scope === "study" ? tabViewText(target.study, target.bank) : null;
  writeTabState(deps.storage.session, target.keys, view, needsSave ? text : null);
  if (needsSave) target.queue.request();
}

function configure(store: Store, source: BankSource, initialMode?: Mode): void {
  const { deps } = store;
  const bank = createBankIndex(source, deps.course);
  const keys = deps.keys.profile(deps.device.key(), bank.bank.id);
  const loaded = loadProgress(deps.storage, bank, keys);
  if (initialMode) loaded.study.mode = initialMode;
  const next: Active = {
    bank,
    keys,
    study: loaded.study,
    queue: createSaveQueue(
      deps.storage.exclusive,
      keys.progress,
      () => {
        saveLocked(store, next);
      },
      deps.report
    ),
    sampling: loaded.sampling,
    exams: loaded.exams,
    examsDirty: false,
    persist: loaded.persist,
    stale: null
  };
  store.active = next;
  if (loaded.persist.kind === "corrupt-storage") deps.hooks.corruptStorage?.(loaded.persist.message);
  else deps.hooks.corruptStorageCleared?.();
  deps.hooks.bankConfigured(bank, loaded.report);
}

function followRevision(store: Store, target: Active, revision: string): "reconfigured" | "stale" {
  const custom = store.deps.storedCustomBank();
  if (custom && custom.id === target.bank.bank.id && bankIdentity(custom) === revision) {
    configure(store, { bank: custom, custom: true, variants: noVariants });
    return "reconfigured";
  }
  target.stale = "revision";
  store.deps.hooks.staleTab();
  return "stale";
}

function mergeStored(store: Store, target: Active, stored: StoredProgress | null): ReconcileResult {
  if (stored?.bankRevision && stored.bankRevision !== target.bank.revision)
    return followRevision(store, target, stored.bankRevision);
  target.stale = null;
  return stored && commitProgress(target, storedToIncoming(stored, target.bank)).changed ? "merged" : "same";
}

function reconcileProgressRead(store: Store, target: Active, read: StoredRead): ReconcileResult {
  if (read.kind === "unreadable") return "same";
  if (read.kind === "corrupt") {
    reportCorrupt(store, target, read.text, read.message);
    return "same";
  }
  const text = read.kind === "absent" ? null : read.text;
  if (matchesStoredText(target.persist, text)) return "same";
  const wasCorrupt = target.persist.kind === "corrupt-storage";
  const outcome = mergeStored(store, target, read.kind === "progress" ? read.progress : null);
  if (outcome !== "reconfigured" && target.persist.kind !== "storage-unavailable") {
    target.persist = { kind: "ok", text };
    if (wasCorrupt) store.deps.hooks.corruptStorageCleared?.();
  }
  return outcome;
}

function reconcile(store: Store): ReconcileResult {
  const target = store.active;
  if (!target) return "same";
  if (target.stale === "bank-recovery") return "stale";
  const sidecarsChanged = syncLocalSidecars(store.deps.storage.local, target.bank, target.keys, target, {});
  const read = readProgress(store.deps.storage.local, target.keys.progress);
  const outcome = reconcileProgressRead(store, target, read);
  if (outcome === "reconfigured" || outcome === "stale") return outcome;
  return outcome === "merged" || sidecarsChanged ? "merged" : "same";
}

function applyRemote(
  store: Store,
  target: Active,
  remote: RemoteProgress,
  requireExamSave: boolean
): { readonly kind: "storage-unavailable" } | ({ readonly kind: "ok" } & MergeSummary) {
  const applied = mergeRemoteTarget(store.deps.storage.local, target, remote, requireExamSave);
  if (applied.kind === "storage-unavailable") {
    store.deps.hooks.storageSaved(false);
    return applied;
  }
  if (!applied.examsSaved) store.deps.hooks.storageSaved(false);
  if (applied.studyChanged) save(store, "progress");
  const { changed, matched, settingsChanged, examsAdded } = applied;
  return { kind: "ok", changed, matched, settingsChanged, examsAdded };
}

function mergeRemote(store: Store, remote: RemoteProgress): MergeSummary {
  const target = store.active;
  if (!target || target.stale === "bank-recovery") return unchanged;
  const applied = applyRemote(store, target, remote, false);
  return applied.kind === "ok" ? applied : unchanged;
}

function snapshot({ active }: Store, maxBytes?: number | null): ProgressSnapshot {
  if (!active) return { records: {} };
  const { study, sampling, exams, bank } = active;
  return progressSnapshot(
    { records: study.records, reviewSettings: study.reviewSettings, sampling, exams },
    bank,
    maxBytes
  );
}

function reconcileActive(store: Store): Active | null {
  reconcile(store);
  return store.active;
}

function importProgress(store: Store, value: unknown): ImportResult {
  const bankId = store.active?.bank.bank.id;
  const file = bankId === undefined ? null : decodeProgressFile(value, bankId);
  if (!file?.ok) return { kind: "wrong-file" };
  const target = reconcileActive(store);
  if (!target || target.stale || target.bank.bank.id !== file.value.bank) return { kind: "stale" };
  const applied = applyRemote(store, target, file.value, true);
  return applied.kind === "ok" ? { ...applied, kind: "merged" } : applied;
}

function saveReviewSettings(store: Store, choice: Omit<ReviewSettings, "updatedAt">): ReviewSettingsResult {
  const target = reconcileActive(store);
  if (!target || target.stale) return "stale";
  const updatedAt = nextStamp(store.deps.clock.now(), target.study.reviewSettings.updatedAt);
  const settings = decodeSavedReviewSettings({ ...choice, updatedAt });
  if (!settings) return "invalid";
  target.study.reviewSettings = settings;
  save(store, "progress");
  return "saved";
}

function setSampling(store: Store, name: keyof SamplingPreferences, enabled: boolean): SamplingResult {
  const target = reconcileActive(store);
  if (!target?.bank.variants.size) return "unavailable";
  if (target.stale) return "stale";
  const updatedAt = nextStamp(store.deps.clock.now(), target.sampling[name].updatedAt);
  saveLocalSampling(store.deps.storage.local, target.bank, target.keys, target, name, enabled, updatedAt);
  return "saved";
}

function recordExam(store: Store, attempt: ExamAttempt): ExamRecordResult {
  const decoded = decodeExamAttempt(attempt);
  if (!decoded) return "invalid";
  const target = reconcileActive(store);
  if (!target || target.stale) return "stale";
  const wrote = saveLocalExam(store.deps.storage.local, target.keys, target, decoded);
  store.deps.hooks.storageSaved(wrote.ok);
  return wrote.ok ? "saved" : "storage-unavailable";
}

function createProgressOperations(store: Store): ProgressStore {
  const { deps } = store;
  return {
    bank: () => store.active?.bank ?? null,
    study: () => store.active?.study ?? null,
    sampling: () => store.active?.sampling ?? defaultSamplingPreferences(),
    exams: () => store.active?.exams ?? [],
    persistStatus: () => store.active?.persist.kind ?? "ok",
    isStale: () => Boolean(store.active?.stale),
    configure(source, initialMode) {
      configure(store, source, initialMode);
    },
    reconcile: () => reconcile(store),
    requireBankRecovery() {
      if (store.active) store.active.stale = "bank-recovery";
    },
    mergeRemote: remote => mergeRemote(store, remote),
    beginCorruptRecovery() {
      const target = store.active;
      if (!target || target.stale === "bank-recovery") return null;
      const key = deps.device.key();
      return beginCorruptRecovery(target, {
        storage: deps.storage,
        report: deps.report,
        isActive: () => store.active === target && deps.device.key() === key,
        reconcile: read => (reconcileProgressRead(store, target, read) === "stale" ? "stale" : "changed"),
        recovered: () => deps.hooks.corruptStorageCleared?.()
      });
    },
    snapshot: () => snapshot(store),
    exportProgress() {
      const target = reconcileActive(store);
      return !target || target.stale === "bank-recovery"
        ? null
        : { schemaVersion: 1, bank: target.bank.bank.id, ...snapshot(store, null) };
    },
    importProgress: value => importProgress(store, value),
    saveReviewSettings: choice => saveReviewSettings(store, choice),
    setSampling: (name, enabled) => setSampling(store, name, enabled),
    recordExam: attempt => recordExam(store, attempt)
  };
}

export function createProgressStore(deps: ProgressStoreDeps): {
  readonly store: ProgressStore;
  readonly studySession: StudySessionStore;
} {
  const state: Store = { deps, active: null };
  return {
    store: createProgressOperations(state),
    studySession: {
      edit: update => (state.active ? update(state.active.study) : undefined),
      save: () => {
        save(state, "study");
      }
    }
  };
}
