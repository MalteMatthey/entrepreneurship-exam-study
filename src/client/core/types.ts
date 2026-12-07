import type { ReviewSettings, SamplingPreference, SamplingPreferences } from "../../shared/progress.ts";
import type { TranscriptRange } from "../../shared/transcript.ts";

export type { ReviewSettings, SamplingPreference, SamplingPreferences };

export type Random = () => number;

export const questionKinds = ["original", "generated", "lecture", "recording"] as const;
export type QuestionKind = (typeof questionKinds)[number];
export const modes = ["practice", "exam", "parked", "history", "settings"] as const;
export type Mode = (typeof modes)[number];
export const chartViews = ["today", "week", "activity"] as const;
export type ChartView = (typeof chartViews)[number];
export const questionOrders = ["slide", "shuffle"] as const;
export type QuestionOrder = (typeof questionOrders)[number];
export type HistorySort = "recent" | "most-attempts" | "fewest-attempts" | "accuracy" | "due" | "lecture";
export type ParkedSort = "recent" | "oldest" | "lecture" | "attempts";
export type ReviewResult = "correct" | "incorrect" | "needs-review" | "self-assessed" | "assisted";
export type ActivityType = "new" | "recall" | "retry";

export interface SlideSource {
  readonly lecture: number;
  readonly page: number;
  readonly title?: string;
  readonly stem?: string;
}

export interface Question {
  readonly id: string;
  readonly lecture: number;
  readonly kind: QuestionKind;
  readonly stem: string;
  readonly options: readonly string[];
  readonly answer: number | null;
  readonly explanation: string;
  readonly concept: string;
  readonly page: number | null;
  readonly slideTitle: string;
  readonly slideLecture?: number;
  readonly slideSourceLecture?: number;
  readonly slideSourcePage?: number | null;
  readonly slideSourceTitle?: string;
  readonly additionalSlideSources?: readonly SlideSource[];
  readonly paper?: string;
  readonly number?: string | number;
  readonly examPage?: number;
  readonly keyPage?: number | null;
  readonly figure?: string;
  readonly figureRevision?: string;
  readonly figureAlt?: string;
  readonly figureCaption?: string;
  readonly contextUrl?: string;
  readonly contextTitle?: string;
  readonly transcript?: TranscriptRange;
  readonly selfAssess?: boolean;
  readonly ungraded?: boolean;
  readonly relatedOriginals?: readonly string[];
}

export interface Bank {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly questions: readonly Question[];
  readonly revision?: string;
}

export interface ScenarioSample {
  readonly id: `v${number}`;
  readonly stem: string;
  readonly explanation: string;
  readonly options: readonly string[];
  readonly answer: number;
}

export interface ProgressRecord {
  firstSeen?: string;
  lastReviewed?: string;
  due?: string;
  recallStreak?: number;
  recallAttempts?: number;
  recallCorrect?: number;
  practiceCount?: number;
  syncReviewedAt?: number;
  syncParkedAt?: number;
  reviewRequestedAt?: number;
  lastResult?: ReviewResult;
  parked?: boolean;
  everIncorrect?: true;
  firstRecallByDay?: Record<string, [number, boolean]>;
  activityByDay?: Record<string, Record<string, ActivityType>>;
}

export type ReadonlyRecord = DeepReadonly<ProgressRecord>;
export type ReadonlyRecords = Readonly<Record<string, ReadonlyRecord | undefined>>;

export interface Draft {
  text: string;
  cleared: boolean;
  updatedAt: number;
  writer: string;
  signature: string;
}

export interface SessionItem {
  id: string;
  retry: boolean;
  optionOrder?: number[];
  sampleNumber?: number;
}

export interface Feedback {
  title: string;
  schedule?: string;
  hard?: boolean;
  assisted?: boolean;
  awaitingSelfRating?: boolean;
  sample?: number;
}

export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends ReadonlyMap<infer K, infer V>
    ? ReadonlyMap<DeepReadonly<K>, DeepReadonly<V>>
    : T extends ReadonlySet<infer V>
      ? ReadonlySet<DeepReadonly<V>>
      : T extends object
        ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
        : T;

export type QuestionFormat =
  | { readonly kind: "choice"; readonly options: readonly string[]; readonly answer: number | null }
  | { readonly kind: "free-response"; readonly selfAssess: boolean };

export type FocusTarget =
  | "question-title"
  | "feedback-title"
  | "hide-slide"
  | "unknown-choice"
  | "exam-title"
  | "parked-title"
  | "history-title"
  | "settings-title"
  | "empty-title";

export interface Session {
  items: SessionItem[];
  index: number;
  selected: number | null;
  feedback: Feedback | null;
  questionOrder?: QuestionOrder;
  reviewsWerePaused?: boolean;
  openPeekId?: string | null;
  response?: string;
}

export type CardContext =
  | {
      readonly kind: "session";
      readonly mode: "practice" | "parked";
      readonly session: DeepReadonly<Session>;
      readonly entry: DeepReadonly<SessionItem>;
    }
  | {
      readonly kind: "history";
      readonly record: ReadonlyRecord;
      readonly feedback: DeepReadonly<Feedback>;
    };

export interface TabView {
  day: string;
  mode: Mode;
  lectures: string[];
  origins: QuestionKind[];
  papers: string[];
  historySort: HistorySort;
  parkedSort: ParkedSort;
  sessions: Record<string, Session>;
  drafts: Record<string, Draft>;
  pendingPeeks: Record<string, true>;
}

export interface StudyState extends TabView {
  records: Record<string, ProgressRecord>;
  reviewSettings: ReviewSettings;
}
