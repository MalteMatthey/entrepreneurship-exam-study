import type { ExamAttempt, ExamAttemptItem } from "../../../shared/exams.ts";
import type { BankIndex } from "../bank.ts";
import { explanationForDisplay, sampleCountFor, sampleQuestion } from "../card.ts";
import { lectureFilterLabel, type CourseLabels } from "../labels.ts";
import { resolveCitations, type Citations } from "../sources.ts";
import type { Question } from "../types.ts";
import { examItemSignature } from "./selection.ts";
import { formatDurationLabel } from "./session.ts";

export type ExamReviewFilter = "all" | "wrong";
export type ExamItemOutcome = "correct" | "incorrect" | "unanswered";

export interface ExamReviewOption {
  readonly position: number;
  readonly text: string;
  readonly isSelected: boolean;
  readonly isCorrect: boolean;
}

export interface ExamReviewItem {
  readonly number: number;
  readonly id: string;
  readonly outcome: ExamItemOutcome;
  readonly available: boolean;
  readonly origin: string;
  readonly lecture: string;
  readonly sampleLabel: string;
  readonly stem: string;
  readonly figure: string | null;
  readonly figureAlt: string;
  readonly figureCaption: string;
  readonly options: readonly ExamReviewOption[];
  readonly explanation: string;
  readonly citations: Citations | null;
}

export interface ExamReviewSummary {
  readonly id: string;
  readonly label: string;
  readonly completedAt: number;
  readonly score: number;
  readonly total: number;
  readonly percent: number;
  readonly correctCount: number;
  readonly wrongCount: number;
  readonly unansweredCount: number;
  readonly durationLabel: string;
  readonly elapsedLabel: string;
  readonly overtimeSec: number;
  readonly overtimeLabel: string;
}

export interface ExamReviewView {
  readonly summary: ExamReviewSummary;
  readonly items: readonly ExamReviewItem[];
  readonly totalItems: number;
}

const examDateFormatter = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit"
});

function outcomeOf(item: ExamAttemptItem): ExamItemOutcome {
  if (item.correct) return "correct";
  return item.selected === null ? "unanswered" : "incorrect";
}

function buildAvailableRow(
  item: ExamAttemptItem,
  number: number,
  canonical: Question,
  bank: BankIndex,
  course: CourseLabels
): ExamReviewItem {
  const question = sampleQuestion(canonical, bank.variants, item.sample);
  const adaptedExam = canonical.kind === "original" && item.sample > 1;
  const citations = resolveCitations(canonical, course, adaptedExam);
  const sampleCount = sampleCountFor(canonical.id, bank.variants);
  const sampleLabel = item.sample > 0 && sampleCount > 1 ? `Sample ${String(item.sample)}/${String(sampleCount)}` : "";
  const options: ExamReviewOption[] = item.optionOrder.map((optionIndex, pos) => ({
    position: pos + 1,
    text: question.options[optionIndex] ?? "",
    isSelected: item.selected === optionIndex,
    isCorrect: question.answer === optionIndex
  }));
  return {
    number,
    id: item.id,
    outcome: outcomeOf(item),
    available: true,
    origin: citations.origin,
    lecture: lectureFilterLabel(course, canonical.lecture),
    sampleLabel,
    stem: question.stem,
    figure: question.figure ?? null,
    figureAlt: question.figureAlt ?? "Question illustration",
    figureCaption: question.figureCaption ?? "",
    options,
    explanation: explanationForDisplay(question, item.optionOrder, course.explanationOverrides),
    citations
  };
}

function buildUnavailableRow(item: ExamAttemptItem, number: number): ExamReviewItem {
  return {
    number,
    id: item.id,
    outcome: outcomeOf(item),
    available: false,
    origin: item.id,
    lecture: "",
    sampleLabel: "",
    stem: "This question was edited or removed in a newer question bank revision.",
    figure: null,
    figureAlt: "",
    figureCaption: "",
    options: [],
    explanation: "",
    citations: null
  };
}

function reviewItemMatchesBank(
  item: ExamAttemptItem,
  canonical: Question | undefined,
  bank: BankIndex
): canonical is Question {
  if (!canonical) return false;
  if (item.sample > 1 && bank.variants.get(item.id)?.[item.sample - 2] === undefined) return false;
  if (item.signature !== examItemSignature(canonical, bank, item.sample)) return false;
  return sampleQuestion(canonical, bank.variants, item.sample).options.length === item.optionOrder.length;
}

export function buildExamReview(
  attempt: ExamAttempt,
  bank: BankIndex,
  course: CourseLabels,
  filter: ExamReviewFilter
): ExamReviewView {
  let wrongCount = 0;
  let unansweredCount = 0;
  const rows: ExamReviewItem[] = [];
  for (const [index, item] of attempt.items.entries()) {
    const outcome = outcomeOf(item);
    if (outcome === "incorrect") wrongCount += 1;
    else if (outcome === "unanswered") unansweredCount += 1;
    if (filter === "wrong" && outcome === "correct") continue;
    const canonical = bank.byId.get(item.id);
    rows.push(
      reviewItemMatchesBank(item, canonical, bank)
        ? buildAvailableRow(item, index + 1, canonical, bank, course)
        : buildUnavailableRow(item, index + 1)
    );
  }
  const overtimeSec = Math.max(0, attempt.elapsedSec - attempt.durationSec);
  const percent = attempt.total > 0 ? Math.round((attempt.score / attempt.total) * 100) : 0;
  return {
    summary: {
      id: attempt.id,
      label: attempt.label,
      completedAt: attempt.completedAt,
      score: attempt.score,
      total: attempt.total,
      percent,
      correctCount: attempt.score,
      wrongCount,
      unansweredCount,
      durationLabel: formatDurationLabel(attempt.durationSec),
      elapsedLabel: formatDurationLabel(attempt.elapsedSec),
      overtimeSec,
      overtimeLabel: overtimeSec > 0 ? `+${formatDurationLabel(overtimeSec)}` : ""
    },
    items: rows,
    totalItems: attempt.items.length
  };
}

export function formatExamDate(timestamp: number): string {
  return examDateFormatter.format(new Date(timestamp));
}
