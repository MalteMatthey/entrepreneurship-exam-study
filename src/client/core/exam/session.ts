import { isBoolean, isCount, isInteger, isObject, isOneOf, isString } from "../../../shared/decode.ts";
import {
  examVariantModes,
  isExamOptionOrder,
  isValidExamSelection,
  maxElapsedSec,
  maxExamItems,
  type ExamAttempt,
  type ExamAttemptItem,
  type ExamVariantMode
} from "../../../shared/exams.ts";
import type { BankIndex } from "../bank.ts";
import { sampleQuestion } from "../card.ts";
import { examItemSignature, type GeneratedExamItem } from "./selection.ts";

export interface ActiveExamItem {
  readonly id: string;
  readonly signature: string;
  readonly sample: number;
  readonly optionOrder: readonly number[];
  readonly selected: number | null;
  readonly flagged: boolean;
}

export interface ActiveExam {
  readonly id: string;
  readonly bankRevision: string;
  readonly label: string;
  readonly variantMode: ExamVariantMode;
  readonly durationSec: number;
  readonly startedAt: number;
  readonly elapsedBeforeMs: number;
  readonly runningSince: number | null;
  readonly index: number;
  readonly items: readonly ActiveExamItem[];
}

export interface CreateActiveExamInput {
  readonly id: string;
  readonly bankRevision: string;
  readonly label: string;
  readonly variantMode: ExamVariantMode;
  readonly durationSec: number;
  readonly now: number;
  readonly items: readonly GeneratedExamItem[];
}

export function createActiveExam(input: CreateActiveExamInput): ActiveExam {
  return {
    id: input.id,
    bankRevision: input.bankRevision,
    label: input.label,
    variantMode: input.variantMode,
    durationSec: input.durationSec,
    startedAt: input.now,
    elapsedBeforeMs: 0,
    runningSince: input.now,
    index: 0,
    items: input.items
  };
}

export function examElapsedMs(exam: ActiveExam, now: number): number {
  const activeMs = exam.runningSince === null ? 0 : Math.max(0, now - exam.runningSince);
  return exam.elapsedBeforeMs + activeMs;
}

export function examElapsedSec(exam: ActiveExam, now: number): number {
  return Math.floor(examElapsedMs(exam, now) / 1000);
}

export function examRemainingSec(exam: ActiveExam, now: number): number {
  return exam.durationSec - examElapsedSec(exam, now);
}

export function formatExamClock(seconds: number): string {
  const overtime = seconds < 0;
  const total = Math.abs(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  const clock = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return overtime ? `+${clock}` : clock;
}

export function formatDurationLabel(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  if (mins === 0) return `${String(secs)}s`;
  return secs === 0 ? `${String(mins)}m` : `${String(mins)}m ${String(secs)}s`;
}

export function pauseActiveExam(exam: ActiveExam, now: number): ActiveExam {
  if (exam.runningSince === null) return exam;
  return { ...exam, elapsedBeforeMs: examElapsedMs(exam, now), runningSince: null };
}

export function resumeActiveExam(exam: ActiveExam, now: number): ActiveExam {
  if (exam.runningSince !== null) return exam;
  return { ...exam, runningSince: now };
}

export function goToExamIndex(exam: ActiveExam, index: number): ActiveExam {
  if (!Number.isInteger(index) || index < 0 || index >= exam.items.length || index === exam.index) return exam;
  return { ...exam, index };
}

function updateItemAt(exam: ActiveExam, index: number, update: (item: ActiveExamItem) => ActiveExamItem): ActiveExam {
  const current = exam.items[index];
  if (!current) return exam;
  const nextItem = update(current);
  if (nextItem === current) return exam;
  const items = exam.items.map((item, idx) => (idx === index ? nextItem : item));
  return { ...exam, items };
}

export function selectExamAnswer(exam: ActiveExam, optionIndex: number, targetItemId?: string): ActiveExam {
  if (exam.runningSince === null) return exam;
  const index = targetItemId === undefined ? exam.index : exam.items.findIndex(item => item.id === targetItemId);
  if (index < 0) return exam;
  return updateItemAt(exam, index, item =>
    item.optionOrder.includes(optionIndex) ? { ...item, selected: optionIndex } : item
  );
}

export function toggleExamFlag(exam: ActiveExam, targetItemId?: string): ActiveExam {
  if (exam.runningSince === null) return exam;
  const index = targetItemId === undefined ? exam.index : exam.items.findIndex(item => item.id === targetItemId);
  if (index < 0) return exam;
  return updateItemAt(exam, index, item => ({ ...item, flagged: !item.flagged }));
}

export function examAnsweredCount(exam: ActiveExam): number {
  let count = 0;
  for (const item of exam.items) if (item.selected !== null) count += 1;
  return count;
}

export function gradeActiveExam(exam: ActiveExam, bank: BankIndex, now: number): ExamAttempt {
  let score = 0;
  const items: ExamAttemptItem[] = exam.items.map(item => {
    const canonical = bank.byId.get(item.id);
    const resolved = canonical ? sampleQuestion(canonical, bank.variants, item.sample) : undefined;
    const correct = Boolean(resolved && resolved.answer !== null && item.selected === resolved.answer);
    if (correct) score += 1;
    return {
      id: item.id,
      signature: item.signature,
      sample: item.sample,
      optionOrder: [...item.optionOrder],
      selected: item.selected,
      correct
    };
  });
  return {
    id: exam.id,
    completedAt: Math.max(1, Math.floor(now)),
    durationSec: exam.durationSec,
    elapsedSec: Math.min(examElapsedSec(exam, now), maxElapsedSec),
    score,
    total: items.length,
    label: exam.label,
    variantMode: exam.variantMode,
    items
  };
}

function isNonEmptyString(value: unknown): value is string {
  return isString(value) && value.length > 0;
}

function decodeActiveExamItem(value: unknown): ActiveExamItem | null {
  if (!isObject(value)) return null;
  const { id, signature, sample, optionOrder, selected, flagged } = value;
  if (!isNonEmptyString(id) || !isNonEmptyString(signature) || !isInteger(sample) || sample < 0 || sample > 3)
    return null;
  if (!isExamOptionOrder(optionOrder) || !isBoolean(flagged) || !isValidExamSelection(selected, optionOrder.length))
    return null;
  return { id, signature, sample, optionOrder: [...optionOrder], selected, flagged };
}

export type ActiveExamDecode =
  | { readonly kind: "ok"; readonly exam: ActiveExam }
  | { readonly kind: "variants-unavailable"; readonly id: string }
  | { readonly kind: "invalid" };

function checkActiveItem(item: ActiveExamItem, bank: BankIndex): "ok" | "variants-unavailable" | "invalid" {
  const canonical = bank.byId.get(item.id);
  if (!canonical) return "invalid";
  if (item.sample > 1) {
    if (!bank.custom && bank.variants.size === 0) return "variants-unavailable";
    if (bank.variants.get(item.id)?.[item.sample - 2] === undefined) return "invalid";
  }
  if (item.signature !== examItemSignature(canonical, bank, item.sample)) return "invalid";
  return sampleQuestion(canonical, bank.variants, item.sample).options.length === item.optionOrder.length
    ? "ok"
    : "invalid";
}

type DecodedActiveItems =
  | { readonly kind: "ok"; readonly items: readonly ActiveExamItem[] }
  | { readonly kind: "variants-unavailable"; readonly count: number }
  | { readonly kind: "invalid" };

function decodeActiveItems(value: unknown, bank: BankIndex): DecodedActiveItems {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxExamItems) return { kind: "invalid" };
  const items: ActiveExamItem[] = [];
  let needsVariants = false;
  for (const entry of value) {
    const item = decodeActiveExamItem(entry);
    if (!item) return { kind: "invalid" };
    const status = checkActiveItem(item, bank);
    if (status === "invalid") return { kind: "invalid" };
    if (status === "variants-unavailable") needsVariants = true;
    items.push(item);
  }
  return needsVariants ? { kind: "variants-unavailable", count: items.length } : { kind: "ok", items };
}

interface ActiveExamTiming {
  readonly durationSec: number;
  readonly startedAt: number;
  readonly elapsedBeforeMs: number;
  readonly runningSince: number | null;
}

function decodeActiveTiming(value: Readonly<Record<string, unknown>>): ActiveExamTiming | null {
  const { durationSec, startedAt, elapsedBeforeMs, runningSince } = value;
  if (!isCount(durationSec) || durationSec <= 0 || !isCount(startedAt) || !isCount(elapsedBeforeMs)) return null;
  if (runningSince !== null && !isCount(runningSince)) return null;
  return { durationSec, startedAt, elapsedBeforeMs, runningSince };
}

interface ActiveExamHeader extends ActiveExamTiming {
  readonly id: string;
  readonly label: string;
  readonly variantMode: ExamVariantMode;
  readonly index: number;
}

function decodeActiveHeader(value: Readonly<Record<string, unknown>>): ActiveExamHeader | null {
  const { id, label, variantMode, index } = value;
  const timing = decodeActiveTiming(value);
  if (!isNonEmptyString(id) || !isNonEmptyString(label) || !isOneOf(examVariantModes, variantMode)) return null;
  return timing && isCount(index) ? { id, label, variantMode, index, ...timing } : null;
}

export function decodeActiveExamState(value: unknown, bank: BankIndex): ActiveExamDecode {
  if (!isObject(value) || value["bankRevision"] !== bank.revision) return { kind: "invalid" };
  const header = decodeActiveHeader(value);
  if (!header) return { kind: "invalid" };
  const decodedItems = decodeActiveItems(value["items"], bank);
  if (decodedItems.kind === "invalid") return { kind: "invalid" };
  if (decodedItems.kind === "variants-unavailable") {
    return header.index < decodedItems.count ? { kind: "variants-unavailable", id: header.id } : { kind: "invalid" };
  }
  if (header.index >= decodedItems.items.length) return { kind: "invalid" };
  return { kind: "ok", exam: { bankRevision: bank.revision, ...header, items: decodedItems.items } };
}

export function decodeActiveExam(value: unknown, bank: BankIndex): ActiveExam | null {
  const decoded = decodeActiveExamState(value, bank);
  return decoded.kind === "ok" ? decoded.exam : null;
}
