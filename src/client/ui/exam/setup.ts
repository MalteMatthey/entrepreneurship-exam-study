import { isOneOf } from "../../../shared/decode.ts";
import { examVariantModes, type ExamAttempt, type ExamVariantMode } from "../../../shared/exams.ts";
import type { BankIndex } from "../../core/bank.ts";
import {
  defaultExamSetupConfig,
  examPoolSummary,
  examPresets,
  isExamEligibleQuestion,
  isExamPresetMinutes,
  type ExamSetupConfig
} from "../../core/exam/selection.ts";
import {
  lectureFilterLabel,
  originFilterLabels,
  paperDisplayName,
  paperFilterLabel,
  plural,
  type CourseLabels
} from "../../core/labels.ts";
import { questionKinds, type QuestionKind, type ReadonlyRecords } from "../../core/types.ts";
import { bindDropdownBehavior, createFilterGroup, type FilterGroup, type FilterOption } from "../filter-group.ts";
import { makeEl } from "./dom.ts";
import { buildHistorySection, makeHistoryRow } from "./history.ts";

export interface ExamSetupCallbacks {
  readonly onConfigChange: (config: ExamSetupConfig) => void;
  readonly onStart: () => void;
  readonly onOpenReview: (examId: string) => void;
}

export interface ExamSetupState {
  readonly bank: BankIndex;
  readonly records: ReadonlyRecords;
  readonly config: ExamSetupConfig;
  readonly history: readonly ExamAttempt[];
  readonly optionalPapers: readonly string[];
  readonly isStale: boolean;
}

export interface ExamSetupView {
  readonly root: HTMLElement;
  render(state: ExamSetupState): void;
  resetBank(): void;
}

const variantLabels: readonly (readonly [ExamVariantMode, string])[] = [
  ["original", "Original wording"],
  ["random", "Random variant"],
  ["study", "Current Study variant"]
];

function makeFilterDetails(doc: Document, id: string, name: string, allLabel: string): HTMLDetailsElement {
  const details = makeEl(doc, "details", "filter-group");
  details.id = id;
  const summary = makeEl(doc, "summary");
  summary.append(makeEl(doc, "span", "filter-name", name), makeEl(doc, "span", "filter-value", allLabel));
  const options = makeEl(doc, "div", "filter-options");
  options.setAttribute("role", "group");
  options.setAttribute("aria-label", name);
  details.append(summary, options);
  return details;
}

function makeCheckbox(
  doc: Document,
  id: string,
  labelText: string
): { label: HTMLLabelElement; input: HTMLInputElement } {
  const label = makeEl(doc, "label", "settings-check");
  const input = makeEl(doc, "input");
  input.id = id;
  input.type = "checkbox";
  label.append(input, doc.createTextNode(labelText));
  return { label, input };
}

function makePresetButton(doc: Document, minutes: number, questionCount: number): HTMLButtonElement {
  const button = makeEl(doc, "button", "exam-preset");
  button.type = "button";
  button.dataset["examMinutes"] = String(minutes);
  button.setAttribute("aria-pressed", "false");
  button.append(
    makeEl(doc, "strong", undefined, `${String(minutes)} min`),
    makeEl(doc, "span", undefined, `${String(questionCount)} ${plural(questionCount, "question")}`)
  );
  return button;
}

function eligibleFilterOptions(
  bank: BankIndex,
  course: CourseLabels
): { lectures: FilterOption[]; origins: FilterOption[]; papers: FilterOption[] } {
  const eligible = bank.questions.filter(isExamEligibleQuestion);
  const lectureSet = new Set(eligible.map(q => String(q.lecture)));
  const originSet = new Set(eligible.map(q => q.kind));
  const paperSet = new Set(eligible.flatMap(q => (q.kind === "original" && q.paper ? [q.paper] : [])));
  return {
    lectures: bank.lectureValues
      .filter(value => lectureSet.has(value))
      .map(value => ({ value, label: lectureFilterLabel(course, value) })),
    origins: questionKinds
      .filter(kind => originSet.has(kind))
      .map(kind => ({ value: kind, label: originFilterLabels[kind] })),
    papers: bank.paperValues
      .filter(value => paperSet.has(value))
      .map(value => ({ value, label: paperFilterLabel(course, value) }))
  };
}

interface SetupNodes {
  readonly root: HTMLElement;
  readonly presetButtons: readonly HTMLButtonElement[];
  readonly filters: { readonly lectures: FilterGroup; readonly origins: FilterGroup; readonly papers: FilterGroup };
  readonly latestWrap: HTMLLabelElement;
  readonly latestInput: HTMLInputElement;
  readonly parkedInput: HTMLInputElement;
  readonly variantWrap: HTMLDivElement;
  readonly variantSelect: HTMLSelectElement;
  readonly poolStatus: HTMLParagraphElement;
  readonly startButton: HTMLButtonElement;
  readonly historyEmpty: HTMLParagraphElement;
  readonly historyList: HTMLUListElement;
}

function buildDurationCard(doc: Document) {
  const card = makeEl(doc, "section", "exam-card");
  const presetsRow = makeEl(doc, "div", "exam-presets");
  presetsRow.setAttribute("role", "group");
  presetsRow.setAttribute("aria-label", "Exam length");
  const presetButtons = examPresets.map(preset => makePresetButton(doc, preset.minutes, preset.questionCount));
  presetsRow.append(...presetButtons);
  card.append(
    makeEl(doc, "h3", undefined, "Exam length"),
    makeEl(doc, "p", "settings-note", "Question count scales strictly with the 35 questions / 60 min exam ratio."),
    presetsRow
  );
  return { card, presetButtons };
}

function buildVariantField(doc: Document) {
  const variantWrap = makeEl(doc, "div", "field exam-variant-field");
  const variantLabel = makeEl(doc, "label", undefined, "Question wording");
  variantLabel.htmlFor = "exam-variant-mode";
  const variantSelect = makeEl(doc, "select");
  variantSelect.id = "exam-variant-mode";
  for (const [value, text] of variantLabels) {
    const option = makeEl(doc, "option", undefined, text);
    option.value = value;
    variantSelect.append(option);
  }
  variantWrap.append(variantLabel, variantSelect);
  return { variantWrap, variantSelect };
}

function buildScopeCard(doc: Document) {
  const card = makeEl(doc, "section", "exam-card");
  const filterRow = makeEl(doc, "div", "exam-filters");
  const lectureEl = makeFilterDetails(doc, "exam-lecture-filter", "Lecture", "All lectures");
  const originEl = makeFilterDetails(doc, "exam-origin-filter", "Question origin", "All origins");
  const paperEl = makeFilterDetails(doc, "exam-paper-filter", "Exam paper", "All papers");
  filterRow.append(lectureEl, originEl, paperEl);
  bindDropdownBehavior([lectureEl, originEl, paperEl]);
  const filters = {
    lectures: createFilterGroup(lectureEl, "All lectures"),
    origins: createFilterGroup(originEl, "All origins"),
    papers: createFilterGroup(paperEl, "All papers")
  };
  const optionsRow = makeEl(doc, "div", "exam-options-row");
  const { label: latestWrap, input: latestInput } = makeCheckbox(doc, "exam-include-latest", "Include latest exams");
  const { label: parkedWrap, input: parkedInput } = makeCheckbox(
    doc,
    "exam-include-parked",
    "Include parked questions"
  );
  const { variantWrap, variantSelect } = buildVariantField(doc);
  optionsRow.append(latestWrap, parkedWrap, variantWrap);

  const startBar = makeEl(doc, "div", "exam-start-bar");
  const poolStatus = makeEl(doc, "p", "exam-pool-status");
  poolStatus.id = "exam-pool-status";
  poolStatus.setAttribute("role", "status");
  const startButton = makeEl(doc, "button", "button", "Start exam");
  startButton.id = "exam-start";
  startButton.type = "button";
  startBar.append(poolStatus, startButton);

  card.append(makeEl(doc, "h3", undefined, "Questions to include"), filterRow, optionsRow, startBar);
  return { card, filters, latestWrap, latestInput, parkedInput, variantWrap, variantSelect, poolStatus, startButton };
}

function buildSetupNodes(doc: Document): SetupNodes {
  const root = makeEl(doc, "div");
  const subtitle = makeEl(
    doc,
    "p",
    "exam-subtitle",
    "Timed multiple-choice mock exam. Answers stay separate from your Study schedule, and completed exams sync across devices."
  );
  const grid = makeEl(doc, "div", "exam-setup-grid");
  const duration = buildDurationCard(doc);
  const scope = buildScopeCard(doc);
  const history = buildHistorySection(doc);
  grid.append(duration.card, scope.card);
  root.append(subtitle, grid, history.section);
  return {
    root,
    presetButtons: duration.presetButtons,
    filters: scope.filters,
    latestWrap: scope.latestWrap,
    latestInput: scope.latestInput,
    parkedInput: scope.parkedInput,
    variantWrap: scope.variantWrap,
    variantSelect: scope.variantSelect,
    poolStatus: scope.poolStatus,
    startButton: scope.startButton,
    historyEmpty: history.historyEmpty,
    historyList: history.historyList
  };
}

function bindSetupEvents(nodes: SetupNodes, getConfig: () => ExamSetupConfig, callbacks: ExamSetupCallbacks): void {
  const update = (patch: Partial<ExamSetupConfig>) => {
    callbacks.onConfigChange({ ...getConfig(), ...patch });
  };
  for (const button of nodes.presetButtons) {
    button.addEventListener("click", () => {
      const minutes = Number(button.dataset["examMinutes"]);
      if (isExamPresetMinutes(minutes)) update({ minutes });
    });
  }
  nodes.filters.lectures.onSelectionChange(lectures => {
    update({ lectures });
  });
  nodes.filters.origins.onSelectionChange(selected => {
    update({ origins: selected.filter((item): item is QuestionKind => isOneOf(questionKinds, item)) });
  });
  nodes.filters.papers.onSelectionChange(papers => {
    update({ papers });
  });
  nodes.latestInput.addEventListener("change", () => {
    update({ includeLatestExams: nodes.latestInput.checked });
  });
  nodes.parkedInput.addEventListener("change", () => {
    update({ includeParked: nodes.parkedInput.checked });
  });
  nodes.variantSelect.addEventListener("change", () => {
    if (isOneOf(examVariantModes, nodes.variantSelect.value)) update({ variantMode: nodes.variantSelect.value });
  });
  nodes.startButton.addEventListener("click", () => {
    callbacks.onStart();
  });
}

function updateLatestLabel(
  nodes: SetupNodes,
  optionalPapers: readonly string[],
  course: CourseLabels,
  bank: BankIndex
): void {
  const activeOptional = bank.custom ? [] : optionalPapers.filter(paper => bank.paperValues.includes(paper));
  nodes.latestWrap.hidden = activeOptional.length === 0;
  if (activeOptional.length === 0) return;
  const names = activeOptional.map(paper => paperDisplayName(course, paper)).join(" & ");
  nodes.latestWrap.replaceChildren(
    nodes.latestInput,
    nodes.latestWrap.ownerDocument.createTextNode(`Include latest exams (${names})`)
  );
}

export function createExamSetupView(doc: Document, course: CourseLabels, callbacks: ExamSetupCallbacks): ExamSetupView {
  const nodes = buildSetupNodes(doc);
  let lastConfig: ExamSetupConfig = defaultExamSetupConfig();
  let configuredBank: BankIndex | null = null;
  bindSetupEvents(nodes, () => lastConfig, callbacks);

  return {
    root: nodes.root,
    resetBank: () => {
      configuredBank = null;
    },
    render: state => {
      lastConfig = state.config;
      if (configuredBank !== state.bank) {
        configuredBank = state.bank;
        const options = eligibleFilterOptions(state.bank, course);
        nodes.filters.lectures.showOptions(options.lectures);
        nodes.filters.origins.showOptions(options.origins);
        nodes.filters.papers.showOptions(options.papers);
        updateLatestLabel(nodes, state.optionalPapers, course, state.bank);
        nodes.variantWrap.hidden = state.bank.variants.size === 0;
      }
      for (const button of nodes.presetButtons) {
        button.setAttribute("aria-pressed", String(Number(button.dataset["examMinutes"]) === state.config.minutes));
      }
      nodes.filters.lectures.showSelection(state.config.lectures);
      nodes.filters.origins.showSelection(state.config.origins);
      nodes.filters.papers.showSelection(state.config.papers);
      nodes.latestInput.checked = state.config.includeLatestExams;
      nodes.parkedInput.checked = state.config.includeParked;
      nodes.variantSelect.value = state.config.variantMode;

      const summary = examPoolSummary(state.bank, state.records, state.config, state.optionalPapers);
      nodes.poolStatus.dataset["blocked"] = String(!summary.canStart);
      nodes.poolStatus.textContent = summary.canStart
        ? `${String(summary.available)} eligible ${plural(summary.available, "question")} · ${String(summary.required)} will be sampled.`
        : `Only ${String(summary.available)} eligible ${plural(summary.available, "question")} — ${String(summary.required)} required for ${String(state.config.minutes)} min. Widen filters or pick a shorter exam.`;
      nodes.startButton.disabled = !summary.canStart || state.isStale;

      nodes.historyEmpty.hidden = state.history.length > 0;
      nodes.historyList.hidden = state.history.length === 0;
      nodes.historyList.replaceChildren(
        ...state.history.map(attempt =>
          makeHistoryRow(doc, attempt, id => {
            callbacks.onOpenReview(id);
          })
        )
      );
    }
  };
}
