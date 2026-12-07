import type { BankIndex } from "../../core/bank.ts";
import { sampleQuestion } from "../../core/card.ts";
import {
  examAnsweredCount,
  examRemainingSec,
  formatExamClock,
  type ActiveExam,
  type ActiveExamItem
} from "../../core/exam/session.ts";
import { makeButton, makeEl } from "./dom.ts";

export interface ExamRunnerCallbacks {
  readonly onSelect: (optionIndex: number) => void;
  readonly onToggleFlag: () => void;
  readonly onGoTo: (index: number) => void;
  readonly onPauseToggle: () => void;
  readonly onRequestSubmit: () => void;
  readonly onDiscard: () => void;
}

export interface ExamRunnerView {
  readonly root: HTMLElement;
  readonly title: HTMLHeadingElement;
  render(exam: ActiveExam, bank: BankIndex, now: number): void;
  updateTimer(exam: ActiveExam, now: number): void;
}

const lowTimeThresholdSec = 300;

interface RunnerNodes {
  readonly root: HTMLElement;
  readonly label: HTMLParagraphElement;
  readonly progress: HTMLParagraphElement;
  readonly timer: HTMLDivElement;
  readonly timerValue: HTMLSpanElement;
  readonly timerTag: HTMLSpanElement;
  readonly pauseButton: HTMLButtonElement;
  readonly submitButton: HTMLButtonElement;
  readonly pausedPanel: HTMLDivElement;
  readonly pausedDetail: HTMLParagraphElement;
  readonly resumeButton: HTMLButtonElement;
  readonly discardButton: HTMLButtonElement;
  readonly body: HTMLDivElement;
  readonly title: HTMLHeadingElement;
  readonly figureWrap: HTMLElement;
  readonly figureImg: HTMLImageElement;
  readonly figureCaption: HTMLElement;
  readonly choices: HTMLFieldSetElement;
  readonly prevButton: HTMLButtonElement;
  readonly flagButton: HTMLButtonElement;
  readonly nextButton: HTMLButtonElement;
  readonly stripGrid: HTMLDivElement;
}

interface MountedRunner {
  questionKey: string | null;
  examId: string | null;
  choiceButtons: Map<number, HTMLButtonElement>;
  dotButtons: HTMLButtonElement[];
  confirmingDiscard: boolean;
}

function buildTimerControls(doc: Document) {
  const controls = makeEl(doc, "div", "exam-topbar-controls");
  const timer = makeEl(doc, "div", "exam-timer");
  timer.id = "exam-timer";
  timer.setAttribute("role", "timer");
  const timerValue = makeEl(doc, "span");
  const timerTag = makeEl(doc, "span", "exam-timer-tag");
  timer.append(timerValue, timerTag);
  const pauseButton = makeButton(doc, "exam-pause", "button button-secondary");
  const submitButton = makeButton(doc, "exam-submit", "button", "Submit exam");
  controls.append(timer, pauseButton, submitButton);
  return { controls, timer, timerValue, timerTag, pauseButton, submitButton };
}

function buildTopbar(doc: Document) {
  const topbar = makeEl(doc, "div", "exam-topbar");
  const info = makeEl(doc, "div", "exam-topbar-info");
  const label = makeEl(doc, "p", "exam-topbar-label");
  const progress = makeEl(doc, "p", "exam-topbar-progress");
  progress.id = "exam-progress-counter";
  info.append(label, progress);
  const timerControls = buildTimerControls(doc);
  topbar.append(info, timerControls.controls);
  return { topbar, label, progress, ...timerControls };
}

function buildPausedPanel(doc: Document) {
  const pausedPanel = makeEl(doc, "div", "exam-paused-panel");
  pausedPanel.id = "exam-paused-panel";
  pausedPanel.hidden = true;
  const pausedDetail = makeEl(doc, "p");
  const actions = makeEl(doc, "div", "exam-paused-actions");
  const resumeButton = makeButton(doc, "exam-resume", "button", "Resume exam");
  const discardButton = makeButton(doc, "exam-discard", "text-button", "Discard exam");
  actions.append(resumeButton, discardButton);
  pausedPanel.append(makeEl(doc, "h3", undefined, "Exam paused"), pausedDetail, actions);
  return { pausedPanel, pausedDetail, resumeButton, discardButton };
}

function buildNavActions(doc: Document) {
  const navActions = makeEl(doc, "div", "exam-nav-actions");
  const leftGroup = makeEl(doc, "div", "exam-nav-group");
  const prevButton = makeButton(doc, "exam-prev", "button button-secondary", "Previous");
  const flagButton = makeButton(doc, "exam-flag", "sources-toggle exam-flag-button");
  flagButton.setAttribute("aria-pressed", "false");
  leftGroup.append(prevButton, flagButton);
  const nextButton = makeButton(doc, "exam-next", "button");
  navActions.append(leftGroup, nextButton);
  return { navActions, prevButton, flagButton, nextButton };
}

function buildStrip(doc: Document) {
  const strip = makeEl(doc, "div", "exam-strip");
  const stripGrid = makeEl(doc, "div", "exam-strip-grid");
  stripGrid.id = "exam-navigator";
  stripGrid.setAttribute("role", "navigation");
  stripGrid.setAttribute("aria-label", "Exam questions");
  strip.append(makeEl(doc, "p", "exam-strip-label", "Questions"), stripGrid);
  return { strip, stripGrid };
}

function buildRunnerBody(doc: Document) {
  const body = makeEl(doc, "div");
  const title = makeEl(doc, "h2", "question");
  title.id = "exam-question-title";
  title.tabIndex = -1;
  const figureWrap = makeEl(doc, "figure", "question-figure");
  figureWrap.hidden = true;
  const figureImg = makeEl(doc, "img");
  figureImg.decoding = "async";
  const figureCaption = makeEl(doc, "figcaption");
  figureWrap.append(figureImg, figureCaption);
  const choices = makeEl(doc, "fieldset", "choices");
  choices.id = "exam-choices";
  const nav = buildNavActions(doc);
  const strip = buildStrip(doc);
  body.append(title, figureWrap, choices, nav.navActions, strip.strip);
  return {
    body,
    title,
    figureWrap,
    figureImg,
    figureCaption,
    choices,
    prevButton: nav.prevButton,
    flagButton: nav.flagButton,
    nextButton: nav.nextButton,
    stripGrid: strip.stripGrid
  };
}

function renderTimerDisplay(nodes: RunnerNodes, exam: ActiveExam, now: number): void {
  const remaining = examRemainingSec(exam, now);
  const paused = exam.runningSince === null;
  const overtime = remaining < 0;
  nodes.timerValue.textContent = formatExamClock(remaining);
  nodes.timerTag.textContent = paused ? "Paused" : overtime ? "Overtime" : "";
  nodes.timer.dataset["state"] = paused
    ? "paused"
    : overtime
      ? "overtime"
      : remaining <= lowTimeThresholdSec
        ? "low"
        : "normal";
  nodes.pauseButton.textContent = paused ? "Resume" : "Pause";
  nodes.pausedDetail.textContent = overtime
    ? `Overtime ${formatExamClock(remaining)}. Question hidden while paused.`
    : `${formatExamClock(remaining)} remaining. Question hidden while paused.`;
}

function applyChoiceState(button: HTMLButtonElement, selected: boolean): void {
  button.className = selected ? "choice-row exam-choice-selected" : "choice-row";
  button.setAttribute("aria-pressed", String(selected));
}

function makeChoiceRow(
  doc: Document,
  optionIndex: number,
  position: number,
  text: string,
  selected: boolean,
  onSelect: (optionIndex: number) => void
): { readonly wrap: HTMLDivElement; readonly button: HTMLButtonElement } {
  const wrap = makeEl(doc, "div", "choice");
  const button = makeEl(doc, "button");
  button.type = "button";
  button.dataset["examOption"] = String(optionIndex);
  applyChoiceState(button, selected);
  button.addEventListener("click", () => {
    onSelect(optionIndex);
  });
  const letter = makeEl(doc, "span", "choice-letter", String(position));
  letter.setAttribute("aria-hidden", "true");
  button.append(letter, makeEl(doc, "span", "choice-text", text));
  wrap.append(button);
  return { wrap, button };
}

function applyDotState(button: HTMLButtonElement, item: ActiveExamItem, index: number, currentIndex: number): void {
  button.dataset["answered"] = String(item.selected !== null);
  button.dataset["flagged"] = String(item.flagged);
  if (index === currentIndex) button.setAttribute("aria-current", "step");
  else button.removeAttribute("aria-current");
  const states = [item.selected !== null ? "answered" : "unanswered"];
  if (item.flagged) states.push("flagged");
  button.setAttribute("aria-label", `Question ${String(index + 1)}, ${states.join(", ")}`);
}

function syncStrip(
  nodes: RunnerNodes,
  mounted: MountedRunner,
  exam: ActiveExam,
  onGoTo: (index: number) => void
): void {
  const doc = nodes.root.ownerDocument;
  if (mounted.examId !== exam.id || mounted.dotButtons.length !== exam.items.length) {
    mounted.examId = exam.id;
    mounted.dotButtons = exam.items.map((entry, idx) => {
      const button = makeEl(doc, "button", "exam-dot", String(idx + 1));
      button.type = "button";
      applyDotState(button, entry, idx, exam.index);
      button.addEventListener("click", () => {
        onGoTo(idx);
      });
      return button;
    });
    nodes.stripGrid.replaceChildren(...mounted.dotButtons);
    return;
  }
  for (const [idx, entry] of exam.items.entries()) {
    const button = mounted.dotButtons[idx];
    if (button) applyDotState(button, entry, idx, exam.index);
  }
}

function syncQuestionChoices(
  nodes: RunnerNodes,
  mounted: MountedRunner,
  exam: ActiveExam,
  item: ActiveExamItem,
  options: readonly string[],
  onSelect: (optionIndex: number) => void
): void {
  const key = `${exam.id}:${String(exam.index)}:${item.id}`;
  if (mounted.questionKey === key) {
    for (const [optIdx, button] of mounted.choiceButtons.entries()) {
      applyChoiceState(button, item.selected === optIdx);
    }
    return;
  }
  mounted.questionKey = key;
  mounted.choiceButtons = new Map();
  const doc = nodes.root.ownerDocument;
  const legend = makeEl(doc, "legend", "sr-only", "Choose one answer");
  const rows = item.optionOrder.map((optIdx, pos) => {
    const { wrap, button } = makeChoiceRow(
      doc,
      optIdx,
      pos + 1,
      options[optIdx] ?? "",
      item.selected === optIdx,
      onSelect
    );
    mounted.choiceButtons.set(optIdx, button);
    return wrap;
  });
  nodes.choices.replaceChildren(legend, ...rows);
}

function renderQuestionCard(
  nodes: RunnerNodes,
  mounted: MountedRunner,
  exam: ActiveExam,
  bank: BankIndex,
  callbacks: ExamRunnerCallbacks
): void {
  const item = exam.items[exam.index];
  const canonical = item ? bank.byId.get(item.id) : undefined;
  if (!item || !canonical) return;
  const question = sampleQuestion(canonical, bank.variants, item.sample);
  nodes.title.textContent = question.stem;
  nodes.figureWrap.hidden = !question.figure;
  if (question.figure) {
    nodes.figureImg.src = question.figure;
    nodes.figureImg.alt = question.figureAlt ?? "Question illustration";
    nodes.figureCaption.textContent = question.figureCaption ?? "";
  }
  syncQuestionChoices(nodes, mounted, exam, item, question.options, callbacks.onSelect);
  nodes.prevButton.disabled = exam.index === 0;
  nodes.flagButton.setAttribute("aria-pressed", String(item.flagged));
  nodes.flagButton.textContent = item.flagged ? "Flagged for review" : "Flag for review";
  nodes.nextButton.textContent = exam.index === exam.items.length - 1 ? "Review & submit" : "Next question";
  syncStrip(nodes, mounted, exam, callbacks.onGoTo);
}

function resetDiscardButton(nodes: RunnerNodes, mounted: MountedRunner): void {
  mounted.confirmingDiscard = false;
  nodes.discardButton.textContent = "Discard exam";
}

export function createExamRunnerView(doc: Document, callbacks: ExamRunnerCallbacks): ExamRunnerView {
  const root = makeEl(doc, "div");
  const top = buildTopbar(doc);
  const paused = buildPausedPanel(doc);
  const body = buildRunnerBody(doc);
  root.append(top.topbar, paused.pausedPanel, body.body);
  const nodes: RunnerNodes = { root, ...top, ...paused, ...body };
  const mounted: MountedRunner = {
    questionKey: null,
    examId: null,
    choiceButtons: new Map(),
    dotButtons: [],
    confirmingDiscard: false
  };
  let currentExam: ActiveExam | null = null;

  nodes.pauseButton.addEventListener("click", () => {
    resetDiscardButton(nodes, mounted);
    callbacks.onPauseToggle();
  });
  nodes.resumeButton.addEventListener("click", () => {
    resetDiscardButton(nodes, mounted);
    callbacks.onPauseToggle();
  });
  nodes.submitButton.addEventListener("click", () => {
    callbacks.onRequestSubmit();
  });
  nodes.discardButton.addEventListener("click", () => {
    if (!mounted.confirmingDiscard) {
      mounted.confirmingDiscard = true;
      nodes.discardButton.textContent = "Confirm discard";
      return;
    }
    resetDiscardButton(nodes, mounted);
    callbacks.onDiscard();
  });
  nodes.prevButton.addEventListener("click", () => {
    if (currentExam && currentExam.index > 0) callbacks.onGoTo(currentExam.index - 1);
  });
  nodes.flagButton.addEventListener("click", () => {
    callbacks.onToggleFlag();
  });
  nodes.nextButton.addEventListener("click", () => {
    if (!currentExam) return;
    if (currentExam.index < currentExam.items.length - 1) callbacks.onGoTo(currentExam.index + 1);
    else callbacks.onRequestSubmit();
  });

  return {
    root,
    title: nodes.title,
    render: (exam, bank, now) => {
      if (currentExam?.id !== exam.id || exam.runningSince !== null) resetDiscardButton(nodes, mounted);
      currentExam = exam;
      const answered = examAnsweredCount(exam);
      const total = exam.items.length;
      nodes.label.textContent = exam.label;
      nodes.progress.textContent = `Question ${String(exam.index + 1)} of ${String(total)} · ${String(answered)}/${String(total)} answered`;
      renderTimerDisplay(nodes, exam, now);
      const isPaused = exam.runningSince === null;
      nodes.pausedPanel.hidden = !isPaused;
      nodes.body.hidden = isPaused;
      if (!isPaused) renderQuestionCard(nodes, mounted, exam, bank, callbacks);
    },
    updateTimer: (exam, now) => {
      currentExam = exam;
      renderTimerDisplay(nodes, exam, now);
    }
  };
}
