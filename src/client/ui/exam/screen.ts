import type { ExamAttempt } from "../../../shared/exams.ts";
import { type ExamReviewFilter } from "../../core/exam/review.ts";
import { defaultExamSetupConfig, type ExamSetupConfig } from "../../core/exam/selection.ts";
import { examRemainingSec, formatExamClock, type ActiveExam } from "../../core/exam/session.ts";
import type { CourseLabels } from "../../core/labels.ts";
import type { ExamStore } from "../../state/exam-store.ts";
import type { Clock } from "../../state/ports.ts";
import type { ProgressStore } from "../../state/progress-store.ts";
import type { Dom } from "../dom.ts";
import type { RenderView, Screen } from "../screen.ts";
import {
  activeItemTarget,
  applyExamWriteOutcome,
  createExamLeaveGuard,
  handleExamKeydown,
  openExamSubmitDialog,
  runExamWrite,
  type ExamActionContext
} from "./actions.ts";
import { makeButton, makeEl } from "./dom.ts";
import { createExamReviewView, type ExamReviewViewHost } from "./review.ts";
import { createExamRunnerView, type ExamRunnerView } from "./runner.ts";
import { createExamSetupView, type ExamSetupView } from "./setup.ts";

export interface ExamScreenDeps {
  readonly dom: Dom;
  readonly course: CourseLabels;
  readonly optionalPapers: readonly string[];
  readonly store: Pick<ProgressStore, "bank" | "study" | "isStale">;
  readonly examStore: ExamStore;
  readonly clock: Pick<Clock, "now">;
  readonly shortcutsEnabled: () => boolean;
  readonly hideStudyCard: () => void;
  readonly reloadPage: () => void;
}

export interface ExamScreenUi {
  readonly screen: Screen;
  bindEvents(): void;
  requestLeave(onConfirm: () => void): void;
  refreshFromStorage(): void;
  resetOnBankChange(): void;
}

interface ExamUiState {
  readonly deps: ExamScreenDeps;
  readonly alert: HTMLParagraphElement;
  readonly blockedPanel: HTMLDivElement;
  readonly setup: ExamSetupView;
  readonly runner: ExamRunnerView;
  readonly review: ExamReviewViewHost;
  config: ExamSetupConfig;
  reviewId: string | null;
  reviewFilter: ExamReviewFilter;
  visible: boolean;
  timerId: ReturnType<typeof setInterval> | null;
}

function setAlert(state: ExamUiState, message: string | null): void {
  state.alert.hidden = !message;
  state.alert.textContent = message ?? "";
  if (message) state.deps.dom.announcement.textContent = message;
}

function updateBadge(dom: Dom, exam: ActiveExam | null, blocked: "variants-unavailable" | null, now: number): void {
  const badge = dom["exam-timer-badge"];
  if (!exam) {
    badge.hidden = blocked === null;
    badge.textContent = blocked === null ? "" : "Saved";
    return;
  }
  badge.hidden = false;
  badge.textContent = exam.runningSince === null ? "Paused" : formatExamClock(examRemainingSec(exam, now));
}

function syncInterval(state: ExamUiState): void {
  const active = state.deps.examStore.active();
  const shouldTick = active !== null && active.runningSince !== null;
  if (shouldTick && state.timerId === null) {
    state.timerId = setInterval(() => {
      const current = state.deps.examStore.active();
      if (!current || current.runningSince === null) {
        syncInterval(state);
        updateBadge(state.deps.dom, current, state.deps.examStore.draftBlocked(), state.deps.clock.now());
        return;
      }
      const now = state.deps.clock.now();
      updateBadge(state.deps.dom, current, null, now);
      if (state.visible) state.runner.updateTimer(current, now);
    }, 1000);
  } else if (!shouldTick && state.timerId !== null) {
    clearInterval(state.timerId);
    state.timerId = null;
  }
}

function selectedAttempt(state: ExamUiState): ExamAttempt | null {
  if (!state.reviewId) return null;
  return state.deps.examStore.history().find(attempt => attempt.id === state.reviewId) ?? null;
}

function activeFocusElement(state: ExamUiState): HTMLElement {
  if (state.deps.examStore.active()) return state.runner.title;
  if (selectedAttempt(state)) return state.review.title;
  return state.deps.dom["exam-title"];
}

function mountView(container: HTMLElement, alert: HTMLElement, root: HTMLElement): void {
  if (
    container.firstElementChild !== alert ||
    container.lastElementChild !== root ||
    container.childElementCount !== 2
  ) {
    container.replaceChildren(alert, root);
  }
}

function closeActiveDialogs(dom: Dom): void {
  if (dom["exam-submit-dialog"].open) dom["exam-submit-dialog"].close();
  if (dom["exam-leave-dialog"].open) dom["exam-leave-dialog"].close();
}

function renderIdleView(
  state: ExamUiState,
  bank: NonNullable<ReturnType<ProgressStore["bank"]>>,
  records: NonNullable<ReturnType<ProgressStore["study"]>>["records"]
): void {
  const { deps } = state;
  if (deps.examStore.draftBlocked() === "variants-unavailable") {
    deps.dom["exam-title"].hidden = false;
    mountView(deps.dom["exam-content"], state.alert, state.blockedPanel);
    return;
  }
  const attempt = selectedAttempt(state);
  if (attempt) {
    deps.dom["exam-title"].hidden = true;
    mountView(deps.dom["exam-content"], state.alert, state.review.root);
    state.review.render(attempt, bank, state.reviewFilter);
    return;
  }
  state.reviewId = null;
  deps.dom["exam-title"].hidden = false;
  mountView(deps.dom["exam-content"], state.alert, state.setup.root);
  state.setup.render({
    bank,
    records,
    config: state.config,
    history: deps.examStore.history(),
    optionalPapers: deps.optionalPapers,
    isStale: deps.store.isStale()
  });
}

function renderCurrent(state: ExamUiState, shouldFocus = false): void {
  const { deps } = state;
  const bank = deps.store.bank();
  const study = deps.store.study();
  const active = deps.examStore.active();
  const now = deps.clock.now();
  if (!active) closeActiveDialogs(deps.dom);
  updateBadge(deps.dom, active, deps.examStore.draftBlocked(), now);
  syncInterval(state);
  if (!state.visible || !bank || !study) return;
  deps.dom["exam-view"].hidden = false;
  if (active) {
    deps.dom["exam-title"].hidden = true;
    mountView(deps.dom["exam-content"], state.alert, state.runner.root);
    state.runner.render(active, bank, now);
  } else {
    renderIdleView(state, bank, study.records);
  }
  if (shouldFocus) activeFocusElement(state).focus();
}

function buildExamViews(doc: Document, state: () => ExamUiState, ctx: ExamActionContext, deps: ExamScreenDeps) {
  async function startExam(): Promise<void> {
    const result = await deps.examStore.start(state().config);
    if (result.kind === "ok") state().reviewId = null;
    applyExamWriteOutcome(ctx, result, true);
  }

  return {
    setup: createExamSetupView(doc, deps.course, {
      onConfigChange: config => {
        state().config = config;
        renderCurrent(state());
      },
      onStart: () => {
        void startExam();
      },
      onOpenReview: examId => {
        const ui = state();
        ui.reviewId = examId;
        ui.reviewFilter = "all";
        setAlert(ui, null);
        renderCurrent(ui, true);
      }
    }),
    runner: createExamRunnerView(doc, {
      onSelect: optionIndex => {
        void runExamWrite(ctx, deps.examStore.selectAnswer(optionIndex, activeItemTarget(deps.examStore)));
      },
      onToggleFlag: () => {
        void runExamWrite(ctx, deps.examStore.toggleFlag(activeItemTarget(deps.examStore)));
      },
      onGoTo: index => {
        void runExamWrite(ctx, deps.examStore.goTo(index, deps.examStore.active()?.id), true);
      },
      onPauseToggle: () => {
        const active = deps.examStore.active();
        if (!active) return;
        const task = active.runningSince === null ? deps.examStore.resume(active.id) : deps.examStore.pause(active.id);
        void runExamWrite(ctx, task);
      },
      onRequestSubmit: () => {
        openExamSubmitDialog(deps.dom, deps.examStore);
      },
      onDiscard: () => {
        void runExamWrite(ctx, deps.examStore.abandon(deps.examStore.active()?.id), true);
      }
    }),
    review: createExamReviewView(doc, deps.course, {
      onBack: () => {
        const ui = state();
        ui.reviewId = null;
        renderCurrent(ui, true);
      },
      onFilterChange: filter => {
        const ui = state();
        ui.reviewFilter = filter;
        renderCurrent(ui);
      }
    })
  };
}

function buildBlockedPanel(doc: Document, reloadPage: () => void): HTMLDivElement {
  const panel = makeEl(doc, "div", "exam-paused-panel");
  panel.id = "exam-variants-blocked";
  const retry = makeButton(doc, "exam-retry-variants", "button", "Reload to retry");
  retry.addEventListener("click", reloadPage);
  const actions = makeEl(doc, "div", "exam-paused-actions");
  actions.append(retry);
  panel.append(
    makeEl(doc, "h3", undefined, "Saved exam waiting for question variants"),
    makeEl(
      doc,
      "p",
      undefined,
      "Your in-progress exam uses scenario variants that could not be downloaded. Your answers are still saved in this browser."
    ),
    actions
  );
  return panel;
}

export function createExamScreen(deps: ExamScreenDeps): ExamScreenUi {
  const doc = deps.dom["exam-view"].ownerDocument;
  const alert = makeEl(doc, "p", "exam-alert");
  alert.id = "exam-alert";
  alert.setAttribute("role", "alert");
  alert.hidden = true;
  const blockedPanel = buildBlockedPanel(doc, deps.reloadPage);
  const ctx: ExamActionContext = {
    dom: deps.dom,
    examStore: deps.examStore,
    shortcutsEnabled: deps.shortcutsEnabled,
    isVisible: () => state.visible,
    setAlert: message => {
      setAlert(state, message);
    },
    render: focus => {
      renderCurrent(state, focus);
    },
    onSubmitted: (attemptId, score, total) => {
      state.reviewId = attemptId;
      state.reviewFilter = "all";
      deps.dom.announcement.textContent = `Exam submitted. Score: ${String(score)} of ${String(total)}.`;
      renderCurrent(state, true);
    },
    onPausedForLeave: () => {
      updateBadge(deps.dom, deps.examStore.active(), deps.examStore.draftBlocked(), deps.clock.now());
      syncInterval(state);
    }
  };
  const views = buildExamViews(doc, () => state, ctx, deps);
  const state: ExamUiState = {
    deps,
    alert,
    blockedPanel,
    ...views,
    config: defaultExamSetupConfig(),
    reviewId: null,
    reviewFilter: "all",
    visible: false,
    timerId: null
  };
  const leaveGuard = createExamLeaveGuard(ctx);

  const screen: Screen = {
    render: (_view: RenderView, focus) => {
      deps.hideStudyCard();
      state.visible = true;
      renderCurrent(state, focus === "exam-title");
    },
    hide: () => {
      state.visible = false;
      deps.dom["exam-view"].hidden = true;
      updateBadge(deps.dom, deps.examStore.active(), deps.examStore.draftBlocked(), deps.clock.now());
      syncInterval(state);
    },
    focusTarget: () => activeFocusElement(state),
    updateProgress: () => {
      if (!state.visible) {
        updateBadge(deps.dom, deps.examStore.active(), deps.examStore.draftBlocked(), deps.clock.now());
        return true;
      }
      if (!deps.examStore.active()) renderCurrent(state);
      return true;
    }
  };

  return {
    screen,
    bindEvents: () => {
      leaveGuard.bindEvents();
      doc.addEventListener("keydown", event => {
        handleExamKeydown(ctx, event);
      });
    },
    requestLeave: leaveGuard.requestLeave,
    refreshFromStorage: () => {
      deps.examStore.reloadActive();
      renderCurrent(state);
    },
    resetOnBankChange: () => {
      state.config = defaultExamSetupConfig();
      state.reviewId = null;
      setAlert(state, null);
      state.setup.resetBank();
      deps.examStore.reloadActive();
      renderCurrent(state);
    }
  };
}
