import { decodeJson, emptyDict, formatDecodeError, ok, parseJson, type Result } from "../../shared/decode.ts";
import { decodeLocalExams, mergeExamAttempts, type ExamAttempt } from "../../shared/exams.ts";
import type { BankIndex } from "../core/bank.ts";
import {
  decodeStoredProgress,
  mergeProgressData,
  snapshotToIncoming,
  storedProgressText,
  storedToIncoming,
  type IncomingProgress,
  type MergeResult,
  type ProgressData,
  type RemoteProgress,
  type StoredProgress
} from "../core/progress-data.ts";
import {
  decodeSamplingPreferences,
  defaultReviewSettings,
  defaultSamplingPreferences,
  mergeSamplingPreferences
} from "../core/records.ts";
import type { SamplingPreferences, StudyState } from "../core/types.ts";
import { restoreTabView } from "../core/view-state.ts";
import type { BrowserStorage, KeyValueStore, StorageFailure } from "./ports.ts";
import type { ProfileKeys } from "./storage-keys.ts";

export type PersistState =
  | { readonly kind: "ok"; readonly text: string | null }
  | { readonly kind: "storage-unavailable" }
  | { readonly kind: "corrupt-storage"; readonly text: string; readonly message: string };

export type PersistStatus = PersistState["kind"];

export type StoredRead =
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "corrupt"; readonly text: string; readonly message: string }
  | { readonly kind: "progress"; readonly text: string; readonly progress: StoredProgress };

export interface LoadReport {
  readonly revisionChanged: boolean;
  readonly preserved: number;
  readonly cleared: number;
}

export interface LoadedProgress {
  readonly study: StudyState;
  readonly sampling: SamplingPreferences;
  readonly exams: readonly ExamAttempt[];
  readonly persist: PersistState;
  readonly report: LoadReport;
}

export function emptyProgressData(): ProgressData {
  return {
    records: emptyDict(),
    reviewSettings: defaultReviewSettings,
    sampling: defaultSamplingPreferences(),
    exams: []
  };
}

export function applyProgressData(study: StudyState, data: ProgressData): void {
  study.records = data.records;
  study.reviewSettings = data.reviewSettings;
  study.sessions = {};
  study.drafts = emptyDict();
  study.pendingPeeks = emptyDict();
}

export function readProgress(area: KeyValueStore, key: string): StoredRead {
  const read = area.read(key);
  if (!read.ok) return { kind: "unreadable" };
  const text = read.value;
  if (text === null) return { kind: "absent" };
  const progress = decodeJson(text, decodeStoredProgress);
  return progress.ok
    ? { kind: "progress", text, progress: progress.value }
    : { kind: "corrupt", text, message: formatDecodeError(progress.error) };
}

export function readSampling(area: KeyValueStore, bank: BankIndex, keys: ProfileKeys): Partial<SamplingPreferences> {
  if (!bank.isCourseBank) return {};
  const read = area.read(keys.samples);
  const parsed = read.ok && read.value !== null ? parseJson(read.value) : null;
  return parsed?.ok ? decodeSamplingPreferences(parsed.value) : {};
}

export function writeSampling(area: KeyValueStore, bank: BankIndex, keys: ProfileKeys, sampling: SamplingPreferences) {
  if (bank.isCourseBank) area.write(keys.samples, JSON.stringify(sampling));
}

export function readExams(area: KeyValueStore, keys: ProfileKeys): readonly ExamAttempt[] {
  const read = area.read(keys.exams);
  const parsed = read.ok && read.value !== null ? parseJson(read.value) : null;
  return parsed?.ok ? decodeLocalExams(parsed.value) : [];
}

export function writeExams(
  area: KeyValueStore,
  keys: ProfileKeys,
  exams: readonly ExamAttempt[]
): Result<null, StorageFailure> {
  return exams.length === 0 ? area.remove(keys.exams) : area.write(keys.exams, JSON.stringify(exams));
}

export interface LocalSidecars {
  sampling: SamplingPreferences;
  exams: readonly ExamAttempt[];
  examsDirty: boolean;
}

export function syncLocalSidecars(
  area: KeyValueStore,
  bank: BankIndex,
  keys: ProfileKeys,
  target: LocalSidecars,
  persist: { readonly sampling?: boolean; readonly exams?: boolean }
): boolean {
  const sampling = mergeSamplingPreferences(target.sampling, readSampling(area, bank, keys));
  target.sampling = sampling.value;
  if (persist.sampling) writeSampling(area, bank, keys, target.sampling);
  const exams = mergeExamAttempts(target.exams, readExams(area, keys));
  target.exams = exams.value;
  if ((persist.exams || target.examsDirty) && writeExams(area, keys, target.exams).ok) {
    target.examsDirty = false;
  }
  return sampling.changed || exams.changed;
}

export function saveLocalSampling(
  area: KeyValueStore,
  bank: BankIndex,
  keys: ProfileKeys,
  target: LocalSidecars,
  name: keyof SamplingPreferences,
  enabled: boolean,
  updatedAt: number
): void {
  target.sampling = mergeSamplingPreferences(target.sampling, { [name]: { enabled, updatedAt } }).value;
  syncLocalSidecars(area, bank, keys, target, { sampling: true });
}

export function saveLocalExams(
  area: KeyValueStore,
  keys: ProfileKeys,
  target: LocalSidecars,
  incoming: readonly ExamAttempt[]
): Result<null, StorageFailure> {
  const stored = area.read(keys.exams);
  if (!stored.ok) return stored;
  const parsed = stored.value !== null ? parseJson(stored.value) : null;
  const existing = parsed?.ok ? decodeLocalExams(parsed.value) : [];
  const merged = mergeExamAttempts(mergeExamAttempts(target.exams, existing).value, incoming).value;
  const wrote = writeExams(area, keys, merged);
  if (!wrote.ok) return wrote;
  target.exams = merged;
  target.examsDirty = false;
  return ok(null);
}

export function saveLocalExam(
  area: KeyValueStore,
  keys: ProfileKeys,
  target: LocalSidecars,
  attempt: ExamAttempt
): Result<null, StorageFailure> {
  return saveLocalExams(area, keys, target, [attempt]);
}

export interface RemoteMergeTarget extends LocalSidecars {
  readonly study: StudyState;
  readonly bank: BankIndex;
  readonly keys: ProfileKeys;
}

function mergeRemoteExams(
  area: KeyValueStore,
  target: RemoteMergeTarget,
  incoming: readonly ExamAttempt[],
  requireExamSave: boolean
): { readonly changed: boolean; readonly added: number; readonly saved: boolean } {
  const preview = mergeExamAttempts(target.exams, incoming);
  const needsPersist = preview.changed || (target.examsDirty && (incoming.length > 0 || !requireExamSave));
  if (!needsPersist) return { changed: false, added: 0, saved: true };
  const wrote = saveLocalExams(area, target.keys, target, incoming);
  if (!wrote.ok && !requireExamSave) {
    target.exams = preview.value;
    target.examsDirty = true;
  }
  const applied = wrote.ok || !requireExamSave;
  return { changed: applied && preview.changed, added: applied ? preview.added : 0, saved: wrote.ok };
}

export function commitProgress(target: RemoteMergeTarget, incoming: IncomingProgress): MergeResult {
  const { study } = target;
  const result = mergeProgressData(
    { records: study.records, reviewSettings: study.reviewSettings, sampling: target.sampling, exams: target.exams },
    incoming
  );
  study.records = result.data.records;
  study.reviewSettings = result.data.reviewSettings;
  target.sampling = result.data.sampling;
  target.exams = result.data.exams;
  return result;
}

export function mergeRemoteTarget(
  area: KeyValueStore,
  target: RemoteMergeTarget,
  remote: RemoteProgress,
  requireExamSave: boolean
):
  | { readonly kind: "storage-unavailable" }
  | {
      readonly kind: "ok";
      readonly studyChanged: boolean;
      readonly examsSaved: boolean;
      readonly changed: boolean;
      readonly matched: number;
      readonly settingsChanged: boolean;
      readonly examsAdded: number;
    } {
  const incoming = snapshotToIncoming(remote, target.bank);
  const exams = mergeRemoteExams(area, target, incoming.exams ?? [], requireExamSave);
  if (!exams.saved && requireExamSave) return { kind: "storage-unavailable" };
  const studyResult = commitProgress(target, { ...incoming, exams: [] });
  if (studyResult.samplingChanged) syncLocalSidecars(area, target.bank, target.keys, target, { sampling: true });
  return {
    kind: "ok",
    studyChanged: studyResult.changed,
    examsSaved: exams.saved,
    changed: studyResult.changed || exams.changed,
    matched: studyResult.matched,
    settingsChanged: studyResult.settingsChanged,
    examsAdded: exams.added
  };
}

export function writeRecoveredProgress(
  storage: BrowserStorage,
  keys: ProfileKeys,
  bank: BankIndex,
  data: ProgressData
): Result<string, StorageFailure> {
  const serialized = storedProgressText(data, bank);
  const wrote = storage.local.write(keys.progress, serialized);
  if (!wrote.ok) return wrote;
  writeSampling(storage.local, bank, keys, data.sampling);
  writeExams(storage.local, keys, data.exams);
  return ok(serialized);
}

export function clearProfileProgress(storage: BrowserStorage, keys: ProfileKeys): Result<null, StorageFailure> {
  const removed = storage.local.remove(keys.progress);
  if (!removed.ok) return removed;
  storage.local.remove(keys.samples);
  storage.local.remove(keys.exams);
  storage.local.remove(keys.activeExam);
  storage.session.remove(keys.progress);
  storage.session.remove(keys.pending);
  return ok(null);
}

function readTabView(area: KeyValueStore, bank: BankIndex, keys: ProfileKeys) {
  const read = area.read(keys.progress);
  const parsed = read.ok && read.value !== null ? parseJson(read.value) : null;
  return restoreTabView(parsed?.ok ? parsed.value : null, bank);
}

function loadReport(stored: StoredProgress | null, bank: BankIndex, preserved: number): LoadReport {
  const total = stored ? Object.keys(stored.records).length : 0;
  const revisionChanged = stored !== null && stored.bankRevision !== null && stored.bankRevision !== bank.revision;
  return { revisionChanged, preserved, cleared: total - preserved };
}

function persistStateOf(read: StoredRead): PersistState {
  switch (read.kind) {
    case "absent":
      return { kind: "ok", text: null };
    case "progress":
      return { kind: "ok", text: read.text };
    case "unreadable":
      return { kind: "storage-unavailable" };
    case "corrupt":
      return { kind: "corrupt-storage", text: read.text, message: read.message };
  }
}

export function loadProgress(storage: BrowserStorage, bank: BankIndex, keys: ProfileKeys): LoadedProgress {
  const read = readProgress(storage.local, keys.progress);
  const stored = read.kind === "progress" ? read.progress : null;
  const incoming = stored ? storedToIncoming(stored, bank) : { records: [], reviewSettings: null };
  const saved = mergeProgressData(emptyProgressData(), {
    ...incoming,
    sampling: readSampling(storage.local, bank, keys),
    exams: readExams(storage.local, keys)
  });
  // An answer waiting to save survives a bank update if its question signature still matches.
  const pending = readProgress(storage.session, keys.pending);
  const { records, reviewSettings, sampling, exams } =
    pending.kind === "progress"
      ? mergeProgressData(saved.data, storedToIncoming(pending.progress, bank)).data
      : saved.data;
  const study: StudyState = Object.seal({ ...readTabView(storage.session, bank, keys), records, reviewSettings });
  return {
    study,
    sampling,
    exams,
    persist: persistStateOf(read),
    report: loadReport(stored, bank, saved.matched)
  };
}

export function writeTabState(
  area: KeyValueStore,
  keys: ProfileKeys,
  view: string | null,
  pending: string | null
): void {
  if (pending === null) area.remove(keys.pending);
  else area.write(keys.pending, pending);
  if (view !== null) area.write(keys.progress, view);
}

function mergeBeforeSave(
  read: Extract<StoredRead, { readonly kind: "absent" | "progress" }>,
  bank: BankIndex,
  persist: PersistState,
  onMerge: (stored: StoredProgress) => void
): boolean {
  const text = read.kind === "absent" ? null : read.text;
  if (read.kind !== "progress" || (persist.kind === "ok" && persist.text === text)) return true;
  if (read.progress.bankRevision !== null && read.progress.bankRevision !== bank.revision) return false;
  onMerge(read.progress);
  return true;
}

export function commitLockedProgress(
  storage: Pick<BrowserStorage, "local" | "session">,
  keys: ProfileKeys,
  bank: BankIndex,
  persist: PersistState,
  onMerge: (stored: StoredProgress) => void,
  serialize: () => string
):
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "stale" }
  | { readonly kind: "storage-unavailable" }
  | { readonly kind: "corrupt"; readonly text: string; readonly message: string } {
  const read = readProgress(storage.local, keys.progress);
  if (read.kind === "unreadable") return { kind: "storage-unavailable" };
  if (read.kind === "corrupt") return { kind: "corrupt", text: read.text, message: read.message };
  if (!mergeBeforeSave(read, bank, persist, onMerge)) return { kind: "stale" };
  const text = read.kind === "absent" ? null : read.text;
  const serialized = serialize();
  if (text !== serialized && !storage.local.write(keys.progress, serialized).ok) {
    return { kind: "storage-unavailable" };
  }
  storage.session.remove(keys.pending);
  return { kind: "ok", text: serialized };
}
