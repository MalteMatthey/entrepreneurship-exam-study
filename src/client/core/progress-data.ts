import {
  emptyDict,
  invalid,
  isObject,
  isString,
  isStringDict,
  ok,
  type Dict,
  type Result
} from "../../shared/decode.ts";
import {
  decodeLocalExams,
  mergeExamAttempts,
  trimExamsToByteBudget,
  utf8ByteLength,
  type ExamAttempt
} from "../../shared/exams.ts";
import {
  decodeProgressSettings,
  decodeSamplingPreferences,
  decodeSavedReviewSettings,
  maxProgressBodyBytes,
  mergeSamplingPreferences,
  updatedProgressSettings,
  type ProgressSettings
} from "../../shared/progress.ts";
import type { BankIndex } from "./bank.ts";
import { latestReviewSettings, mergeProgressRecords, normalizeProgressRecord, sameRecord } from "./records.ts";
import type { ProgressRecord, ReviewSettings, SamplingPreferences } from "./types.ts";

export type Records = Readonly<Dict<ProgressRecord>>;

export interface ProgressData {
  readonly records: Records;
  readonly reviewSettings: ReviewSettings;
  readonly sampling: SamplingPreferences;
  readonly exams: readonly ExamAttempt[];
}

export interface IncomingProgress {
  readonly records: readonly (readonly [string, ProgressRecord])[];
  readonly reviewSettings: ReviewSettings | null;
  readonly sampling: Partial<SamplingPreferences>;
  readonly exams?: readonly ExamAttempt[];
}

export interface MergeResult {
  readonly data: ProgressData;
  readonly changed: boolean;
  readonly matched: number;
  readonly settingsChanged: boolean;
  readonly samplingChanged: boolean;
  readonly examsChanged: boolean;
  readonly examsAdded: number;
}

export interface StoredProgress {
  readonly records: Readonly<Dict<Readonly<Dict<unknown>>>>;
  readonly reviewSettings: ReviewSettings | null;
  readonly questionSignatures: Readonly<Dict<string>>;
  readonly bankRevision: string | null;
}

export interface RemoteProgress extends ProgressSettings {
  readonly records: Readonly<Dict<unknown>>;
}

export interface SnapshotEntry {
  readonly signature: string;
  readonly record: ProgressRecord;
}

export interface ProgressSnapshot extends ProgressSettings {
  readonly records: Dict<SnapshotEntry>;
}

function mergeRecordSets(local: Records, incoming: IncomingProgress["records"]): { value: Records; changed: boolean } {
  const merged = emptyDict<ProgressRecord>();
  for (const [id, record] of Object.entries(local)) merged[id] = record;
  let changed = false;
  for (const [id, record] of incoming) {
    const next = mergeProgressRecords(merged[id], record);
    if (sameRecord(merged[id], next)) continue;
    merged[id] = next;
    changed = true;
  }
  return { value: changed ? merged : local, changed };
}

export function mergeProgressData(local: ProgressData, incoming: IncomingProgress): MergeResult {
  const records = mergeRecordSets(local.records, incoming.records);
  const reviewSettings = incoming.reviewSettings
    ? latestReviewSettings(local.reviewSettings, incoming.reviewSettings)
    : local.reviewSettings;
  const sampling = mergeSamplingPreferences(local.sampling, incoming.sampling);
  const exams = mergeExamAttempts(local.exams, incoming.exams ?? []);
  const settingsChanged = reviewSettings !== local.reviewSettings;
  return {
    data: { records: records.value, reviewSettings, sampling: sampling.value, exams: exams.value },
    changed: records.changed || settingsChanged || sampling.changed || exams.changed,
    matched: incoming.records.length,
    settingsChanged,
    samplingChanged: sampling.changed,
    examsChanged: exams.changed,
    examsAdded: exams.added
  };
}

const isAbsent = (value: unknown): value is null | undefined => value === undefined || value === null;

function storedRecords(value: unknown): Result<Readonly<Dict<Readonly<Dict<unknown>>>>> {
  if (isAbsent(value)) return ok(emptyDict());
  if (!isObject(value) || !Object.values(value).every(isObject))
    return invalid("Stored progress records are not objects.", "records");
  return ok(recordsOf(value));
}

function storedSignatures(value: unknown): Result<Readonly<Dict<string>>> {
  if (isAbsent(value)) return ok(emptyDict());
  if (!isStringDict(value)) return invalid("Stored question signatures are not strings.", "questionSignatures");
  const out = emptyDict<string>();
  for (const [id, signature] of Object.entries(value)) out[id] = signature;
  return ok(out);
}

function storedRevision(value: unknown): Result<string | null> {
  if (isAbsent(value) || value === "") return ok(null);
  return isString(value) ? ok(value) : invalid("The stored bank revision is not a string.", "bankRevision");
}

function storedReviewSettings(value: unknown): Result<ReviewSettings | null> {
  if (isAbsent(value)) return ok(null);
  if (!isObject(value)) return invalid("Stored review settings are not an object.", "reviewSettings");
  // Default reviewSettings (updatedAt: 0) from previous saves decode as null so defaults stay in effect.
  return ok(decodeSavedReviewSettings(value));
}

export function decodeStoredProgress(value: unknown): Result<StoredProgress> {
  if (!isObject(value)) return invalid("Stored progress is not an object.");
  const records = storedRecords(value["records"]);
  const reviewSettings = storedReviewSettings(value["reviewSettings"]);
  const questionSignatures = storedSignatures(value["questionSignatures"]);
  const bankRevision = storedRevision(value["bankRevision"]);
  if (!records.ok) return records;
  if (!reviewSettings.ok) return reviewSettings;
  if (!questionSignatures.ok) return questionSignatures;
  if (!bankRevision.ok) return bankRevision;
  return ok({
    records: records.value,
    reviewSettings: reviewSettings.value,
    questionSignatures: questionSignatures.value,
    bankRevision: bankRevision.value
  });
}

function recordsOf(records: Readonly<Dict<unknown>>): Readonly<Dict<Readonly<Dict<unknown>>>> {
  const out = emptyDict<Readonly<Dict<unknown>>>();
  for (const [id, record] of Object.entries(records)) {
    if (isObject(record)) out[id] = record;
  }
  return out;
}

export function storedToIncoming(stored: StoredProgress, bank: BankIndex): IncomingProgress {
  const records = Object.entries(stored.records).flatMap(([id, record]) =>
    bank.byId.has(id) && stored.questionSignatures[id] === bank.signatures[id]
      ? [[id, normalizeProgressRecord(record)] as const]
      : []
  );
  return { records, reviewSettings: stored.reviewSettings, sampling: {} };
}

export function snapshotToIncoming(remote: RemoteProgress, bank: BankIndex): IncomingProgress {
  const records = Object.entries(remote.records).flatMap(([id, item]) =>
    bank.byId.has(id) && isObject(item) && item["signature"] === bank.signatures[id] && isObject(item["record"])
      ? [[id, normalizeProgressRecord(item["record"])] as const]
      : []
  );
  return {
    records,
    reviewSettings: remote.reviewSettings ? decodeSavedReviewSettings(remote.reviewSettings) : null,
    sampling: bank.isCourseBank && remote.sampling ? decodeSamplingPreferences(remote.sampling) : {},
    exams: remote.exams ? decodeLocalExams(remote.exams) : []
  };
}

export function progressSnapshot(
  data: ProgressData,
  bank: BankIndex,
  maxBytes: number | null = maxProgressBodyBytes
): ProgressSnapshot {
  const records = emptyDict<SnapshotEntry>();
  for (const [id, record] of Object.entries(data.records)) {
    const signature = bank.signatures[id];
    if (bank.byId.has(id) && signature !== undefined)
      records[id] = { signature, record: normalizeProgressRecord({ ...record }) };
  }
  const base = {
    records,
    ...updatedProgressSettings(data.reviewSettings, bank.isCourseBank ? data.sampling : undefined)
  };
  const exams =
    maxBytes === null ? data.exams : trimExamsToByteBudget(utf8ByteLength(JSON.stringify(base)), data.exams, maxBytes);
  return exams.length > 0 ? { ...base, exams } : base;
}

// Tabs compare localStorage text directly to skip re-reads, so the top-level key order must stay fixed.
export function storedProgressText(data: Pick<ProgressData, "records" | "reviewSettings">, bank: BankIndex): string {
  const { records, reviewSettings } = data;
  return JSON.stringify({ records, reviewSettings, questionSignatures: bank.signatures, bankRevision: bank.revision });
}

export interface ProgressFile extends RemoteProgress {
  readonly schemaVersion: 1;
  readonly bank: string;
}

export function decodeProgressFile(value: unknown, bankId: string): Result<ProgressFile> {
  if (!isObject(value) || value["schemaVersion"] !== 1 || value["bank"] !== bankId || !isObject(value["records"]))
    return invalid("Choose a progress file for the current question bank.");
  return ok({
    schemaVersion: 1,
    bank: bankId,
    records: value["records"],
    ...decodeProgressSettings(value, "omit")
  });
}
