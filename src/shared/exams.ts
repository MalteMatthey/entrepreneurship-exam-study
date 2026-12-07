import { isBoolean, isCount, isInteger, isObject, isOneOf, isString } from "./decode.ts";
import { isProgressRecordId, isProgressSignature } from "./ids.ts";

export const maxSavedExams = 50;
export const maxExamItems = 200;
export const maxExamOptions = 16;
export const maxElapsedSec = 86_400 * 7;
export const maxExamTimestamp = 8_640_000_000_000_000;
export const examVariantModes = ["original", "random", "study"] as const;
export type ExamVariantMode = (typeof examVariantModes)[number];

export interface ExamAttemptItem {
  readonly id: string;
  readonly signature: string;
  readonly sample: number;
  readonly optionOrder: readonly number[];
  readonly selected: number | null;
  readonly correct: boolean;
}

export interface ExamAttempt {
  readonly id: string;
  readonly completedAt: number;
  readonly durationSec: number;
  readonly elapsedSec: number;
  readonly score: number;
  readonly total: number;
  readonly label: string;
  readonly variantMode: ExamVariantMode;
  readonly items: readonly ExamAttemptItem[];
}

const examIdPattern = /^[A-Za-z0-9_-]{1,64}$/;
const maxLabelLength = 120;
const maxDurationSec = 86_400;

export function isExamOptionOrder(value: unknown): value is readonly number[] {
  if (!Array.isArray(value) || value.length < 2 || value.length > maxExamOptions) return false;
  const seen = new Set<number>();
  for (const entry of value) {
    if (!isInteger(entry) || entry < 0 || entry >= value.length || seen.has(entry)) return false;
    seen.add(entry);
  }
  return true;
}

export function isValidExamSelection(selected: unknown, optionCount: number): selected is number | null {
  return selected === null || (isInteger(selected) && selected >= 0 && selected < optionCount);
}

function isValidSample(value: unknown): value is number {
  return isInteger(value) && value >= 0 && value <= 3;
}

function decodeItemOutcome(
  selected: unknown,
  correct: unknown,
  optionCount: number
): { readonly selected: number | null; readonly correct: boolean } | null {
  if (!isValidExamSelection(selected, optionCount) || !isBoolean(correct) || (selected === null && correct)) {
    return null;
  }
  return { selected, correct };
}

export function decodeExamAttemptItem(value: unknown): ExamAttemptItem | null {
  if (!isObject(value) || Object.keys(value).length !== 6) return null;
  const { id, signature, sample, optionOrder, selected, correct } = value;
  if (!isProgressRecordId(id) || !isProgressSignature(signature) || !isValidSample(sample)) return null;
  if (!isExamOptionOrder(optionOrder)) return null;
  const outcome = decodeItemOutcome(selected, correct, optionOrder.length);
  return outcome ? { id, signature, sample, optionOrder: [...optionOrder], ...outcome } : null;
}

function decodeExamItems(value: unknown): readonly ExamAttemptItem[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxExamItems) return null;
  const seen = new Set<string>();
  const items: ExamAttemptItem[] = [];
  for (const entry of value) {
    const item = decodeExamAttemptItem(entry);
    if (!item || seen.has(item.id)) return null;
    seen.add(item.id);
    items.push(item);
  }
  return items;
}

interface AttemptTimings {
  readonly completedAt: number;
  readonly durationSec: number;
  readonly elapsedSec: number;
}

function decodeAttemptTimings(completedAt: unknown, durationSec: unknown, elapsedSec: unknown): AttemptTimings | null {
  if (!isCount(completedAt) || completedAt <= 0 || completedAt > maxExamTimestamp) return null;
  if (!isCount(durationSec) || durationSec <= 0 || durationSec > maxDurationSec) return null;
  if (!isCount(elapsedSec) || elapsedSec > maxElapsedSec) return null;
  return { completedAt, durationSec, elapsedSec };
}

function isValidLabel(value: unknown): value is string {
  return isString(value) && value.trim().length > 0 && value.length <= maxLabelLength;
}

function isValidExamId(value: unknown): value is string {
  return isString(value) && examIdPattern.test(value);
}

function decodeScore(
  score: unknown,
  total: unknown,
  items: readonly ExamAttemptItem[]
): { score: number; total: number } | null {
  const expectedScore = items.filter(item => item.correct).length;
  if (!isCount(total) || total !== items.length || !isCount(score) || score !== expectedScore) return null;
  return { score, total };
}

export function decodeExamAttempt(value: unknown): ExamAttempt | null {
  if (!isObject(value) || Object.keys(value).length !== 9) return null;
  const { id, completedAt, durationSec, elapsedSec, score, total, label, variantMode, items } = value;
  const timings = decodeAttemptTimings(completedAt, durationSec, elapsedSec);
  const decodedItems = decodeExamItems(items);
  if (
    !isValidExamId(id) ||
    !timings ||
    !isValidLabel(label) ||
    !isOneOf(examVariantModes, variantMode) ||
    !decodedItems
  )
    return null;
  const counts = decodeScore(score, total, decodedItems);
  return counts ? { id, ...timings, ...counts, label, variantMode, items: decodedItems } : null;
}

export function decodeSavedExams(value: unknown): readonly ExamAttempt[] | null {
  if (!Array.isArray(value) || value.length > maxSavedExams) return null;
  const seen = new Set<string>();
  const attempts: ExamAttempt[] = [];
  for (const entry of value) {
    const decoded = decodeExamAttempt(entry);
    if (!decoded || seen.has(decoded.id)) return null;
    seen.add(decoded.id);
    attempts.push(decoded);
  }
  return attempts;
}

export function decodeLocalExams(value: unknown): readonly ExamAttempt[] {
  if (!Array.isArray(value)) return [];
  const attempts: ExamAttempt[] = [];
  for (const entry of value) {
    const decoded = decodeExamAttempt(entry);
    if (decoded) attempts.push(decoded);
  }
  return mergeExamAttempts([], attempts).value;
}

function compareAttempts(left: ExamAttempt, right: ExamAttempt): number {
  if (left.completedAt !== right.completedAt) return right.completedAt - left.completedAt;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function mergeExamAttempts(
  current: readonly ExamAttempt[],
  incoming: readonly ExamAttempt[]
): { readonly value: readonly ExamAttempt[]; readonly changed: boolean; readonly added: number } {
  const byId = new Map<string, ExamAttempt>();
  for (const attempt of current) byId.set(attempt.id, attempt);
  let added = 0;
  for (const attempt of incoming) {
    if (byId.has(attempt.id)) continue;
    byId.set(attempt.id, attempt);
    added += 1;
  }
  const merged = [...byId.values()].sort(compareAttempts).slice(0, maxSavedExams);
  const changed =
    merged.length !== current.length || merged.some((attempt, index) => attempt.id !== current[index]?.id);
  return { value: changed ? merged : current, changed, added };
}

const utf8Encoder = new TextEncoder();
const envelopeOverheadBytes = 96;

export function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Keeps the newest prefix of `exams` that fits inside `maxBytes` alongside the serialized base document. */
export function trimExamsToByteBudget(
  baseDocumentBytes: number,
  exams: readonly ExamAttempt[],
  maxBytes: number
): readonly ExamAttempt[] {
  if (exams.length === 0) return exams;
  // Reserve space for `,"exams":[]` plus `"revision":<max-safe-int>,` and normalizer overhead.
  const budget = maxBytes - baseDocumentBytes - envelopeOverheadBytes;
  if (budget <= 0) return [];
  const kept: ExamAttempt[] = [];
  let used = 0;
  for (const attempt of exams) {
    const entryBytes = utf8ByteLength(JSON.stringify(attempt)) + (kept.length > 0 ? 1 : 0);
    if (used + entryBytes > budget) break;
    used += entryBytes;
    kept.push(attempt);
  }
  return kept.length === exams.length ? exams : kept;
}
