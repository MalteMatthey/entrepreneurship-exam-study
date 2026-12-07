import type { BankIndex } from "./bank.ts";
import { shuffleOptionOrder } from "./card.ts";
import type { CourseLabels } from "./labels.ts";
import { selectParked, type ParkedFilter } from "./parked-view.ts";
import { nextStamp } from "./records.ts";
import { reviewRequested } from "./scheduling.ts";
import type { ActionOutcome } from "./study-actions.ts";
import {
  questionKinds,
  type FocusTarget,
  type HistorySort,
  type Mode,
  type ParkedSort,
  type ProgressRecord,
  type Random,
  type StudyState
} from "./types.ts";
import { orderedSelection } from "./view-state.ts";

export type ViewAction =
  | { readonly type: "set-lectures"; readonly lectures: readonly string[] }
  | { readonly type: "set-origins"; readonly origins: readonly string[] }
  | { readonly type: "set-papers"; readonly papers: readonly string[] }
  | { readonly type: "set-mode"; readonly mode: Mode }
  | { readonly type: "open-settings" }
  | { readonly type: "set-history-sort"; readonly sort: HistorySort }
  | { readonly type: "set-parked-sort"; readonly sort: ParkedSort }
  | { readonly type: "open-parked"; readonly questionId: string; readonly filter: ParkedFilter }
  | { readonly type: "close-parked" }
  | { readonly type: "queue-history"; readonly questionId: string };

export interface ViewActionContext {
  readonly bank: Pick<BankIndex, "questions" | "byId" | "lectureValues" | "paperValues">;
  readonly course: Pick<CourseLabels, "lectureNames" | "paperNames">;
  readonly now: () => number;
  readonly random: Random;
}

const changed: ActionOutcome = { kind: "changed", sync: false };
const ignored: ActionOutcome = { kind: "ignored" };
const savedView: ActionOutcome = { kind: "view-saved" };

const modeFocusTarget: Readonly<Record<Mode, FocusTarget>> = {
  practice: "question-title",
  exam: "exam-title",
  parked: "parked-title",
  history: "history-title",
  settings: "settings-title"
};

export function clearParkedSession(study: StudyState): void {
  Reflect.deleteProperty(study.sessions, "parked");
}

function applySetLectures(
  study: StudyState,
  lectureValues: readonly string[],
  chosen: readonly string[]
): ActionOutcome {
  const lectures = orderedSelection(lectureValues, chosen);
  if (!lectures) return ignored;
  study.lectures = lectures;
  return changed;
}

function applySetOrigins(study: StudyState, chosen: readonly string[]): ActionOutcome {
  const origins = orderedSelection(questionKinds, chosen);
  if (!origins) return ignored;
  study.origins = origins;
  return changed;
}

function applySetPapers(study: StudyState, paperValues: readonly string[], chosen: readonly string[]): ActionOutcome {
  const papers = orderedSelection(paperValues, chosen);
  if (!papers) return ignored;
  study.papers = papers;
  return changed;
}

function applySetMode(study: StudyState, mode: Mode): ActionOutcome {
  if (study.mode === "parked" || mode === "parked") clearParkedSession(study);
  study.mode = mode;
  return { kind: "changed", focus: modeFocusTarget[mode], sync: false };
}

function applyOpenParked(
  study: StudyState,
  context: ViewActionContext,
  questionId: string,
  filter: ParkedFilter
): ActionOutcome {
  if (study.mode !== "parked") return ignored;
  const { rows } = selectParked(context.bank, study.records, { course: context.course, filter });
  const index = rows.findIndex(row => row.id === questionId);
  if (index < 0) return changed;
  const items = rows.slice(index).map(row => {
    const question = context.bank.byId.get(row.id);
    const optionOrder = question ? shuffleOptionOrder(question.options, context.random) : undefined;
    return { id: row.id, retry: false, ...(optionOrder !== undefined && { optionOrder }) };
  });
  study.sessions["parked"] = { items, index: 0, selected: null, feedback: null };
  return { kind: "changed", focus: "question-title", sync: false };
}

function applyCloseParked(study: StudyState): ActionOutcome {
  const session = study.sessions["parked"];
  const focusId = session?.items[session.index]?.id;
  clearParkedSession(study);
  return { kind: "changed", sync: false, closeParked: { focusId } };
}

function applyQueueHistory(study: StudyState, context: ViewActionContext, questionId: string): ActionOutcome {
  if (study.mode !== "history" || !context.bank.byId.has(questionId)) return ignored;
  const existing = study.records[questionId];
  if (!existing?.firstSeen || (reviewRequested(existing) && !existing.parked)) return ignored;
  const now = context.now();
  const next: ProgressRecord = {
    ...existing,
    reviewRequestedAt: nextStamp(now, existing.syncReviewedAt || 0)
  };
  if (next.parked) {
    next.parked = false;
    next.syncParkedAt = nextStamp(now, existing.syncParkedAt || 0);
  }
  study.records[questionId] = next;
  return { kind: "changed", announce: "Question added to Study.", sync: true };
}

type ViewActions = { [K in ViewAction["type"]]: Extract<ViewAction, { readonly type: K }> };
type ViewHandlers = {
  readonly [K in keyof ViewActions]: (
    study: StudyState,
    context: ViewActionContext,
    action: ViewActions[K]
  ) => ActionOutcome;
};

const viewHandlers: ViewHandlers = {
  "set-lectures": (study, context, action) => applySetLectures(study, context.bank.lectureValues, action.lectures),
  "set-origins": (study, _context, action) => applySetOrigins(study, action.origins),
  "set-papers": (study, context, action) => applySetPapers(study, context.bank.paperValues, action.papers),
  "set-mode": (study, _context, action) => applySetMode(study, action.mode),
  "open-settings": study => {
    if (study.mode === "parked") clearParkedSession(study);
    study.mode = "settings";
    return changed;
  },
  "set-history-sort": (study, _context, action) => {
    study.historySort = action.sort;
    return savedView;
  },
  "set-parked-sort": (study, _context, action) => {
    study.parkedSort = action.sort;
    return savedView;
  },
  "open-parked": (study, context, action) => applyOpenParked(study, context, action.questionId, action.filter),
  "close-parked": applyCloseParked,
  "queue-history": (study, context, action) => applyQueueHistory(study, context, action.questionId)
};

export function applyViewAction<K extends keyof ViewActions>(
  study: StudyState,
  context: ViewActionContext,
  action: ViewActions[K] & { readonly type: K }
): ActionOutcome {
  return viewHandlers[action.type](study, context, action);
}
