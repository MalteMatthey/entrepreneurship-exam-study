import { maxExamOptions, type ExamVariantMode } from "../../../shared/exams.ts";
import { isProgressQuestion, questionFormat, type BankIndex } from "../bank.ts";
import {
  nextSampleForRecord,
  sampleCountFor,
  sampleQuestion,
  samplingEnabledFor,
  shuffle,
  shuffleOptionOrder
} from "../card.ts";
import { bankIdentity } from "../fingerprint.ts";
import { lectureFilterLabel, paperDisplayName, plural, type CourseLabels } from "../labels.ts";
import type { Question, QuestionKind, Random, ReadonlyRecords, SamplingPreferences } from "../types.ts";

export interface ExamPreset {
  readonly minutes: number;
  readonly durationSec: number;
  readonly questionCount: number;
}

const defaultExamMinutes = 60;
const defaultExamQuestions = 35;

export function examQuestionCount(minutes: number): number {
  return Math.max(1, Math.round((minutes * defaultExamQuestions) / defaultExamMinutes));
}

const presetMinutes = [15, 30, 45, 60, 90] as const;
export type ExamPresetMinutes = (typeof presetMinutes)[number];

export const examPresets: readonly ExamPreset[] = presetMinutes.map(minutes => ({
  minutes,
  durationSec: minutes * 60,
  questionCount: examQuestionCount(minutes)
}));

export const defaultExamPresetMinutes: ExamPresetMinutes = 60;

export function isExamPresetMinutes(value: number): value is ExamPresetMinutes {
  return presetMinutes.some(preset => preset === value);
}

const defaultExamPreset: ExamPreset = {
  minutes: defaultExamMinutes,
  durationSec: defaultExamMinutes * 60,
  questionCount: defaultExamQuestions
};

export function presetForMinutes(minutes: ExamPresetMinutes): ExamPreset {
  return examPresets.find(preset => preset.minutes === minutes) ?? defaultExamPreset;
}

export interface ExamSetupConfig {
  readonly minutes: ExamPresetMinutes;
  readonly lectures: readonly string[];
  readonly origins: readonly QuestionKind[];
  readonly papers: readonly string[];
  readonly includeLatestExams: boolean;
  readonly includeParked: boolean;
  readonly variantMode: ExamVariantMode;
}

export function defaultExamSetupConfig(): ExamSetupConfig {
  return {
    minutes: defaultExamPresetMinutes,
    lectures: [],
    origins: [],
    papers: [],
    includeLatestExams: false,
    includeParked: false,
    variantMode: "original"
  };
}

export function isExamEligibleQuestion(question: Question): boolean {
  const format = questionFormat(question);
  return (
    format.kind === "choice" &&
    format.answer !== null &&
    format.options.length >= 2 &&
    format.options.length <= maxExamOptions &&
    isProgressQuestion(question)
  );
}

export function examItemSignature(
  question: Question,
  bank: Pick<BankIndex, "signatures" | "variants">,
  sample: number
): string {
  if (sample <= 1) return bank.signatures[question.id] ?? bankIdentity({ id: question.id, question });
  return bankIdentity({ id: question.id, question: sampleQuestion(question, bank.variants, sample) });
}

function excludedOptionalPaper(
  question: Question,
  config: ExamSetupConfig,
  optionalPapers: readonly string[]
): boolean {
  if (!question.paper || !optionalPapers.includes(question.paper)) return false;
  return !config.includeLatestExams && !config.papers.includes(question.paper);
}

function matchesScopeFilters(question: Question, config: ExamSetupConfig): boolean {
  if (config.lectures.length > 0 && !config.lectures.includes(String(question.lecture))) return false;
  if (config.origins.length > 0 && !config.origins.includes(question.kind)) return false;
  if (
    config.papers.length > 0 &&
    !(question.kind === "original" && question.paper && config.papers.includes(question.paper))
  ) {
    return false;
  }
  return true;
}

export function eligibleExamQuestions(
  bank: BankIndex,
  records: ReadonlyRecords,
  config: ExamSetupConfig,
  optionalPapers: readonly string[]
): Question[] {
  const effectiveOptional = bank.custom ? [] : optionalPapers;
  return bank.questions.filter(question => {
    if (!isExamEligibleQuestion(question)) return false;
    if (!config.includeParked && records[question.id]?.parked) return false;
    if (excludedOptionalPaper(question, config, effectiveOptional)) return false;
    return matchesScopeFilters(question, config);
  });
}

export function examPoolSummary(
  bank: BankIndex,
  records: ReadonlyRecords,
  config: ExamSetupConfig,
  optionalPapers: readonly string[]
): {
  readonly available: number;
  readonly required: number;
  readonly canStart: boolean;
  readonly pool: readonly Question[];
} {
  const pool = eligibleExamQuestions(bank, records, config, optionalPapers);
  const required = presetForMinutes(config.minutes).questionCount;
  return { available: pool.length, required, canStart: pool.length >= required, pool };
}

function isSingleFullPastExam(pool: readonly Question[], config: ExamSetupConfig, required: number): boolean {
  if (config.papers.length !== 1 || config.lectures.length > 0 || pool.length !== required) return false;
  if (config.origins.length > 0 && (config.origins.length !== 1 || config.origins[0] !== "original")) return false;
  return pool.every(question => question.kind === "original" && question.paper === config.papers[0]);
}

function comparePaperNumber(left: Question, right: Question): number {
  const leftNum = Number(left.number);
  const rightNum = Number(right.number);
  if (Number.isFinite(leftNum) && Number.isFinite(rightNum) && leftNum !== rightNum) return leftNum - rightNum;
  return String(left.number ?? left.id).localeCompare(String(right.number ?? right.id));
}

export function resolveExamSample(
  question: Question,
  bank: BankIndex,
  config: Pick<ExamSetupConfig, "variantMode">,
  context: { readonly records: ReadonlyRecords; readonly sampling: SamplingPreferences; readonly random: Random }
): number {
  const count = sampleCountFor(question.id, bank.variants);
  if (count < 2 || config.variantMode === "original") return 0;
  if (config.variantMode === "random") return Math.floor(context.random() * count) + 1;
  if (!samplingEnabledFor(question, context.sampling)) return 0;
  return nextSampleForRecord(context.records[question.id], count);
}

export interface GeneratedExamItem {
  readonly id: string;
  readonly signature: string;
  readonly sample: number;
  readonly optionOrder: readonly number[];
  readonly selected: null;
  readonly flagged: false;
}

export function pickExamItems(
  pool: readonly Question[],
  bank: BankIndex,
  config: ExamSetupConfig,
  context: { readonly records: ReadonlyRecords; readonly sampling: SamplingPreferences; readonly random: Random }
): GeneratedExamItem[] | null {
  const required = presetForMinutes(config.minutes).questionCount;
  if (pool.length < required) return null;
  const chosen = isSingleFullPastExam(pool, config, required)
    ? [...pool].sort(comparePaperNumber)
    : shuffle(pool, context.random).slice(0, required);
  return chosen.map(question => {
    const sample = resolveExamSample(question, bank, config, context);
    const resolved = sampleQuestion(question, bank.variants, sample);
    const optionOrder = shuffleOptionOrder(resolved.options, context.random);
    return {
      id: question.id,
      signature: examItemSignature(question, bank, sample),
      sample,
      optionOrder,
      selected: null,
      flagged: false
    };
  });
}

const originScopeLabels: Readonly<Record<QuestionKind, string>> = {
  original: "Past exams",
  generated: "Generated questions",
  lecture: "Lecture questions",
  recording: "Recordings"
};

function scopeTitle(
  config: ExamSetupConfig,
  course: Pick<CourseLabels, "lectureNames" | "nameOnlyLectures" | "paperNames">
): string {
  const [onlyPaper] = config.papers;
  if (config.papers.length === 1 && onlyPaper) return paperDisplayName(course, onlyPaper);
  if (config.papers.length > 1) return `${String(config.papers.length)} exam papers`;
  const [onlyLecture] = config.lectures;
  if (config.lectures.length === 1 && onlyLecture) return lectureFilterLabel(course, onlyLecture);
  if (config.lectures.length > 1) return `${String(config.lectures.length)} lectures`;
  const [onlyOrigin] = config.origins;
  if (config.origins.length === 1 && onlyOrigin) return originScopeLabels[onlyOrigin];
  return config.includeLatestExams ? "All questions (incl. latest)" : "All questions";
}

export function examLabelFor(
  config: ExamSetupConfig,
  course: Pick<CourseLabels, "lectureNames" | "nameOnlyLectures" | "paperNames">,
  questionCount: number
): string {
  const raw = `${scopeTitle(config, course)} · ${String(questionCount)} ${plural(questionCount, "question")}`;
  return raw.length <= 120 ? raw : `${raw.slice(0, 117)}…`;
}
