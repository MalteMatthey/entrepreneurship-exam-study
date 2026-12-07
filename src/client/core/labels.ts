import type { CourseMeta } from "../../shared/course.ts";
import { calendarDate, dayFormatter } from "./dates.ts";
import { intervals } from "./records.ts";
import type { ProgressStatus } from "./scheduling.ts";
import type {
  ActivityType,
  ChartView,
  DeepReadonly,
  ProgressRecord,
  Question,
  QuestionKind,
  ReviewResult,
  ReviewSettings
} from "./types.ts";

export const originFilterLabels: Readonly<Record<QuestionKind, string>> = {
  original: "Original exam questions",
  generated: "Generated questions",
  lecture: "Lecture questions",
  recording: "Recordings"
};

export type AssistedSource = "transcript" | "slide";

export type CourseLabels = Pick<
  CourseMeta,
  "title" | "lectureNames" | "nameOnlyLectures" | "paperNames" | "sourceFiles" | "explanationOverrides"
>;

export const progressStatusOrder: readonly ProgressStatus[] = [
  "new",
  "learning",
  "due",
  "recalled",
  "parked",
  "ungraded"
];

export const progressStatusLabels: Readonly<Record<ProgressStatus, string>> = {
  new: "New",
  learning: "Learning",
  due: "Due now",
  recalled: "Recalled",
  parked: "Parked",
  ungraded: "Ungraded"
};

export const activityTypeLabels: Readonly<Record<ActivityType, string>> = {
  new: "New",
  recall: "Recall",
  retry: "Retry"
};

export const chartViewTitles: Readonly<Record<ChartView, string>> = {
  today: "Accuracy today",
  week: "Recall over the last 7 days",
  activity: "Study activity over the last 7 days"
};

const resultLabels: Readonly<Record<ReviewResult, string>> = {
  correct: "Correct",
  incorrect: "Incorrect",
  "needs-review": "Needs review",
  "self-assessed": "Self-assessed",
  assisted: "Practiced with slide"
};

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

export function lectureDisplayName(course: Pick<CourseLabels, "lectureNames">, lecture: number | string): string {
  const key = String(lecture);
  return course.lectureNames[key] || `Lecture ${key}`;
}

export function lectureFilterLabel(
  course: Pick<CourseLabels, "lectureNames" | "nameOnlyLectures">,
  lecture: number | string
): string {
  const name = lectureDisplayName(course, lecture);
  if (course.nameOnlyLectures.some(item => String(item) === String(lecture))) return name;
  return `Lecture ${String(lecture)}: ${name}`;
}

export function paperDisplayName(course: Pick<CourseLabels, "paperNames">, paper: string): string {
  return course.paperNames[paper] || paper;
}

export function paperFilterLabel(course: Pick<CourseLabels, "paperNames">, paper: string): string {
  const name = course.paperNames[paper];
  return name ? `${name} (${paper})` : paper;
}

export function originText(question: Question, course: Pick<CourseLabels, "paperNames">): string {
  if (question.kind === "original") {
    const paper = question.paper ? paperDisplayName(course, question.paper) : "";
    const number = question.number !== undefined ? ` · Q${String(question.number)}` : "";
    return `Original exam question · ${paper}${number}`;
  }
  if (question.kind === "lecture") return "Lecture question";
  if (question.kind === "recording") return "Recording question";
  return "Generated practice question";
}

export function adaptedOriginText(question: Question, course: Pick<CourseLabels, "paperNames">): string {
  const paper = question.paper ? paperDisplayName(course, question.paper) : "";
  return `Adapted from ${paper} · Q${String(question.number ?? "")}`;
}

export function historyResultLabel(
  record: DeepReadonly<Pick<ProgressRecord, "lastResult">>,
  assistedSource: AssistedSource = "slide"
): string {
  if (assistedSource === "transcript" && record.lastResult === "assisted") return "Practiced with transcript";
  return record.lastResult ? resultLabels[record.lastResult] : "Seen";
}

export function recallAccuracy(stats: { readonly correct: number; readonly attempts: number }): string {
  return stats.attempts ? `${String(Math.round((100 * stats.correct) / stats.attempts))}%` : "—";
}

export function examCaption(deadline: string | null): string {
  return deadline ? `Exam ${dayFormatter.format(calendarDate(deadline))}` : "Lecture and exam practice";
}

export function studyTotalsDetail(
  totals: { readonly done: number; readonly attempts: number; readonly correct: number },
  totalQuestions: number
): string {
  const overall = `${String(totals.done)} of ${String(totalQuestions)} questions done (correct, known, or parked).`;
  const accuracy = totals.attempts
    ? `${String(totals.correct)} of ${String(totals.attempts)} recall attempts correct (${recallAccuracy(totals)}).`
    : "No scored recall attempts yet.";
  return `${overall} ${accuracy}`;
}

export function reviewIntervalSummary(mode: ReviewSettings["mode"], days: number, valid: boolean): string {
  if (!valid) return "Enter a whole number within the allowed range.";
  if (mode === "fixed") return `Repeat every ${String(days)} ${plural(days, "day")} after a successful review.`;
  const range = [...new Set(intervals.map(interval => Math.min(interval, days)))].join(" → ");
  return `${range} ${plural(days, "day")}`;
}
