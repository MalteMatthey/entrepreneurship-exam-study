import { examAnsweredCount, type ActiveExam } from "../../core/exam/session.ts";
import { plural } from "../../core/labels.ts";
import { choiceShortcutKey, ignoredKey } from "../../core/shortcuts.ts";
import type { ExamItemTarget, ExamStore, ExamSubmitResult, ExamWriteResult } from "../../state/exam-store.ts";
import type { Dom } from "../dom.ts";

export interface ExamActionContext {
  readonly dom: Dom;
  readonly examStore: ExamStore;
  readonly shortcutsEnabled: () => boolean;
  readonly isVisible: () => boolean;
  setAlert(message: string | null): void;
  render(focus?: boolean): void;
  onSubmitted(attemptId: string, score: number, total: number): void;
  onPausedForLeave(): void;
}

const storageWriteError = "Could not save your exam change because browser storage is unavailable or full.";
const storageSubmitError =
  "Could not save your exam results because browser storage is unavailable or full. Your active exam is still intact.";

export function activeItemTarget(examStore: ExamStore): ExamItemTarget {
  const active = examStore.active();
  return { examId: active?.id, itemId: active?.items[active.index]?.id };
}

export function applyExamWriteOutcome(ctx: ExamActionContext, result: ExamWriteResult, focusOnOk: boolean): void {
  if (result.kind === "storage-unavailable") {
    ctx.setAlert(storageWriteError);
    ctx.render();
    return;
  }
  if (result.kind === "blocked" || result.kind === "variants-unavailable") {
    ctx.render();
    return;
  }
  ctx.setAlert(null);
  ctx.render(focusOnOk && result.kind === "ok");
}

function submitAlertFor(result: Exclude<ExamSubmitResult, { readonly kind: "submitted" }>): string | null {
  switch (result.kind) {
    case "storage-unavailable":
      return storageSubmitError;
    case "stale":
      return "Reload this page to use the current question bank before submitting.";
    case "invalid":
      return "Could not validate this exam attempt. Your active exam has been kept intact.";
    case "conflict":
      return null;
  }
}

export async function runExamWrite(
  ctx: ExamActionContext,
  task: Promise<ExamWriteResult>,
  focusOnOk = false
): Promise<void> {
  applyExamWriteOutcome(ctx, await task, focusOnOk);
}

export async function runExamSubmit(ctx: ExamActionContext, examId: string | undefined): Promise<void> {
  const result = await ctx.examStore.submit(examId);
  if (result.kind !== "submitted") {
    ctx.setAlert(submitAlertFor(result));
    ctx.render();
    return;
  }
  ctx.setAlert(null);
  ctx.onSubmitted(result.attempt.id, result.attempt.score, result.attempt.total);
}

export function openExamSubmitDialog(dom: Dom, examStore: ExamStore): void {
  const active = examStore.active();
  if (!active) return;
  const answered = examAnsweredCount(active);
  const unanswered = active.items.length - answered;
  dom["exam-submit-message"].textContent = unanswered
    ? `You have answered ${String(answered)} of ${String(active.items.length)} questions (${String(unanswered)} ${plural(unanswered, "question")} still unanswered). Submit anyway?`
    : `You have answered all ${String(active.items.length)} questions. Ready to submit and see your results?`;
  if (!dom["exam-submit-dialog"].open) dom["exam-submit-dialog"].showModal();
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

function canHandleExamKey(ctx: ExamActionContext, event: KeyboardEvent): ActiveExam | null {
  const doc = ctx.dom["exam-view"].ownerDocument;
  if (!ctx.isVisible() || !ctx.shortcutsEnabled() || ignoredKey(event) || isEditableTarget(event.target)) return null;
  if (doc.querySelector("dialog[open]") !== null) return null;
  const active = ctx.examStore.active();
  return active && active.runningSince !== null ? active : null;
}

function handleOptionKey(ctx: ExamActionContext, active: ActiveExam, event: KeyboardEvent): boolean {
  const item = active.items[active.index];
  if (!item) return false;
  const pos = item.optionOrder.findIndex((_opt, idx) => choiceShortcutKey(idx + 1) === event.key);
  if (pos < 0) return false;
  const optionIndex = item.optionOrder[pos];
  if (optionIndex === undefined) return false;
  event.preventDefault();
  void runExamWrite(ctx, ctx.examStore.selectAnswer(optionIndex, { examId: active.id, itemId: item.id }));
  return true;
}

export function handleExamKeydown(ctx: ExamActionContext, event: KeyboardEvent): void {
  const active = canHandleExamKey(ctx, event);
  if (!active || handleOptionKey(ctx, active, event)) return;
  const delta = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
  const next = active.index + delta;
  if (delta === 0 || next < 0 || next >= active.items.length) return;
  event.preventDefault();
  void runExamWrite(ctx, ctx.examStore.goTo(next, active.id), true);
}

export function createExamLeaveGuard(ctx: ExamActionContext) {
  let pendingLeave: (() => void) | null = null;
  const leaveDialog = ctx.dom["exam-leave-dialog"];

  async function confirmLeave(examId: string | undefined, next: (() => void) | null): Promise<void> {
    const result = await ctx.examStore.pause(examId);
    if (result.kind === "storage-unavailable") {
      ctx.setAlert(storageWriteError);
      ctx.render();
      return;
    }
    if (
      result.kind === "variants-unavailable" ||
      (result.kind === "conflict" && result.exam !== null && result.exam.runningSince !== null)
    ) {
      ctx.render();
      return;
    }
    ctx.onPausedForLeave();
    next?.();
  }

  return {
    bindEvents: () => {
      const submitDialog = ctx.dom["exam-submit-dialog"];
      ctx.dom["exam-confirm-submit"].addEventListener("click", () => {
        const examId = ctx.examStore.active()?.id;
        submitDialog.close();
        void runExamSubmit(ctx, examId);
      });
      ctx.dom["exam-confirm-leave"].addEventListener("click", () => {
        const next = pendingLeave;
        const examId = ctx.examStore.active()?.id;
        pendingLeave = null;
        leaveDialog.close();
        void confirmLeave(examId, next);
      });
      leaveDialog.addEventListener("close", () => {
        pendingLeave = null;
      });
    },
    requestLeave: (onConfirm: () => void) => {
      if (!ctx.isVisible() || !ctx.examStore.active()) {
        onConfirm();
        return;
      }
      pendingLeave = onConfirm;
      if (!leaveDialog.open) leaveDialog.showModal();
    }
  };
}
