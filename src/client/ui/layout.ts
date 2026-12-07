import { isOneOf } from "../../shared/decode.ts";
import type { BankIndex } from "../core/bank.ts";
import {
  examCaption,
  lectureFilterLabel,
  originFilterLabels,
  paperFilterLabel,
  studyTotalsDetail,
  type CourseLabels
} from "../core/labels.ts";
import { resolveTheme, themeChoices, toggledChoice } from "../core/theme.ts";
import { studyTotals } from "../core/scheduling.ts";
import { modes, questionKinds, questionOrders } from "../core/types.ts";
import type { ViewAction } from "../core/view-actions.ts";
import type { LoadReport } from "../state/local-progress.ts";
import type { Preferences } from "../state/preferences.ts";
import type { PreferenceName } from "../state/storage-keys.ts";
import type { StudyProgressView } from "../state/study-controller.ts";
import { queryAll, type Dom } from "./dom.ts";
import { bindDropdownBehavior, createFilterGroup, type FilterGroup, type FilterOption } from "./filter-group.ts";
import type { RenderView } from "./screen.ts";
import type { StudyCardHost } from "./study/screen.ts";

type LayoutPreference = Exclude<PreferenceName, "includeOptionalPapers">;

export interface LayoutDeps {
  readonly dom: Dom;
  readonly course: CourseLabels;
  readonly preferences: Preferences;
  readonly cardHost: Pick<StudyCardHost, "refreshSlidePreview" | "refreshShortcuts">;
  readonly refreshStudy: () => void;
  readonly dispatchView: (action: ViewAction) => void;
  readonly requestLeaveMode?: (nextMode: (typeof modes)[number], proceed: () => void) => void;
}

export interface LayoutUi {
  renderChrome(view: RenderView): void;
  updateTotals(view: StudyProgressView): void;
  showConfiguredBank(bank: BankIndex, report: LoadReport): void;
  autoSlidePreview(): boolean;
  adaptFilters(): void;
  applyPreferences(): void;
  applyExternalPreference(name: LayoutPreference): void;
  bindPreferenceEvents(): void;
  bindNavigationEvents(): void;
  bindMediaEvents(): void;
}

const originOptions: readonly FilterOption[] = questionKinds.map(value => ({
  value,
  label: originFilterLabels[value]
}));

interface LayoutState {
  readonly deps: LayoutDeps;
  readonly filters: { readonly lectures: FilterGroup; readonly origins: FilterGroup; readonly papers: FilterGroup };
  readonly modeButtons: readonly HTMLButtonElement[];
  readonly narrowScreen: MediaQueryList;
  readonly desktopSlideScreen: MediaQueryList;
  readonly darkScheme: MediaQueryList;
  filterBank: BankIndex | null;
}

function updateTotals(dom: Dom, view: StudyProgressView): void {
  const { questions } = view.bank;
  const totals = studyTotals(questions, view.study.records, view.study.day);
  dom["daily-plan"].hidden = view.study.mode !== "practice";
  dom["questions-done"].textContent = `${String(totals.done)}/${String(questions.length)}`;
  dom["daily-due"].textContent = String(totals.due);
  dom["daily-recalled"].textContent = String(totals.recalled);
  dom["daily-plan-progress"].max = Math.max(questions.length, 1);
  dom["daily-plan-progress"].value = totals.done;
  dom["daily-plan-detail"].textContent = studyTotalsDetail(totals, questions.length);
  dom["parked-count"].textContent = String(totals.parked);
  dom["parked-count"].hidden = !totals.parked;
}

function renderChrome(state: LayoutState, view: RenderView): void {
  const { dom } = state.deps;
  const { mode, lectures, origins, papers } = view.study;
  for (const button of state.modeButtons) {
    button.setAttribute("aria-pressed", String(button.dataset["mode"] === mode));
  }
  renderFilterOptions(state, view.bank);
  state.filters.lectures.showSelection(lectures);
  state.filters.origins.showSelection(origins);
  state.filters.papers.showSelection(papers);
  dom["question-order"].value = view.questionOrder;
  renderReviewPause(dom, view.reviewsPaused);
  dom["filter-panel"].hidden = mode === "settings" || mode === "parked" || mode === "exam";
  if (dom["filter-panel"].hidden) closeFilterMenus(dom);
  dom["daily-plan-details"].hidden = mode === "settings" || mode === "parked" || mode === "exam";
  const active = [lectures, origins, papers].filter(selected => selected.length > 0).length;
  dom["filter-summary"].textContent = active ? `Filters (${String(active)} active)` : "Filters";
  updateTotals(dom, view);
}

function renderReviewPause(dom: Dom, paused: boolean): void {
  const toggle = dom["reviews-pause-toggle"];
  const action = paused ? "Resume" : "Pause";
  toggle.textContent = action;
  toggle.setAttribute("aria-label", `${action} reviews`);
  toggle.classList.toggle("button-secondary", !paused);
  dom["settings-pause-reviews"].checked = paused;
}

function applyReviewPause({ dom, preferences, refreshStudy }: LayoutDeps): void {
  if (dom["daily-plan"].hidden) renderReviewPause(dom, preferences.get("reviewsPaused"));
  else refreshStudy();
}

function renderFilterOptions(state: LayoutState, bank: BankIndex): void {
  if (state.filterBank === bank) return;
  state.filterBank = bank;
  const { course } = state.deps;
  state.filters.lectures.showOptions(
    bank.lectureValues.map(value => ({ value, label: lectureFilterLabel(course, value) }))
  );
  state.filters.papers.showOptions(bank.paperValues.map(value => ({ value, label: paperFilterLabel(course, value) })));
}

function showConfiguredBank(state: LayoutState, bank: BankIndex, report: LoadReport): void {
  const { dom, course } = state.deps;
  const notice = report.revisionChanged
    ? ` Bank updated. ${String(report.preserved)} unchanged question records kept. ${String(report.cleared)} records for revised or removed questions cleared.`
    : "";
  dom["bank-title"].textContent = course.title;
  dom["exam-date-caption"].textContent = examCaption(bank.deadline);
  dom["bank-status"].textContent =
    `${course.title} · ${String(bank.questions.length)} questions · ${bank.custom ? "imported bank" : "default bank"}.${notice}`;
  dom["restore-bank"].disabled = !bank.custom;
}

function setQuestionSourcesOpen(dom: Dom, open: boolean): void {
  const toggle = dom["question-meta-toggle"];
  toggle.setAttribute("aria-expanded", String(open));
  toggle.textContent = open ? "Hide sources" : "Show sources";
  dom["question-meta"].hidden = !open;
  dom["settings-show-sources"].checked = open;
}

function setSidebarCollapsed(state: LayoutState, collapsed: boolean): void {
  const { dom } = state.deps;
  const toggle = dom["sidebar-toggle"];
  const active = dom.quiz.ownerDocument.activeElement;
  if (
    collapsed &&
    !state.narrowScreen.matches &&
    (dom["sidebar-controls"].contains(active) || dom["sidebar-progress"].contains(active))
  ) {
    toggle.focus({ preventScroll: true });
  }
  dom["study-layout"].toggleAttribute("data-sidebar-collapsed", collapsed);
  const label = collapsed ? "Expand sidebar" : "Collapse sidebar";
  toggle.setAttribute("aria-label", label);
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.title = label;
}

function autoSlidePreview(state: LayoutState): boolean {
  return state.deps.preferences.get("slidePreview") ?? state.desktopSlideScreen.matches;
}

function applySlidePreview(state: LayoutState): void {
  const { dom, preferences } = state.deps;
  const saved = preferences.get("slidePreview");
  dom["settings-slide-preview"].value = saved === null ? "auto" : String(saved);
  state.deps.cardHost.refreshSlidePreview(autoSlidePreview(state));
}

function applyTheme(state: LayoutState): void {
  const { dom, preferences } = state.deps;
  const choice = preferences.get("theme");
  const shown = resolveTheme(choice, state.darkScheme.matches);
  dom["settings-theme"].value = choice;
  dom.quiz.ownerDocument.documentElement.dataset["theme"] = shown;
  const action = shown === "dark" ? "Switch to light theme" : "Switch to dark theme";
  dom["theme-toggle"].setAttribute("aria-label", action);
  dom["theme-toggle"].title = action;
}

function applyExternalPreference(state: LayoutState, name: LayoutPreference): void {
  switch (name) {
    case "sidebarCollapsed":
      setSidebarCollapsed(state, state.deps.preferences.get("sidebarCollapsed"));
      return;
    case "slidePreview":
      applySlidePreview(state);
      return;
    case "sourcesOpen":
      setQuestionSourcesOpen(state.deps.dom, state.deps.preferences.get("sourcesOpen"));
      return;
    case "shortcuts":
      state.deps.cardHost.refreshShortcuts(state.deps.preferences.get("shortcuts"));
      return;
    case "questionOrder":
      state.deps.dom["question-order"].value = state.deps.preferences.get("questionOrder");
      state.deps.refreshStudy();
      return;
    case "reviewsPaused":
      applyReviewPause(state.deps);
      return;
    case "theme":
      applyTheme(state);
      return;
    case "chartView":
    case "tourSeen":
      return;
  }
}

function bindPreferenceEvents(state: LayoutState): void {
  const { dom, preferences, refreshStudy } = state.deps;
  const saveSources = (open: boolean) => {
    preferences.set("sourcesOpen", open);
    setQuestionSourcesOpen(dom, open);
  };
  dom["question-meta-toggle"].addEventListener("click", () => {
    saveSources(!preferences.get("sourcesOpen"));
  });
  dom["settings-show-sources"].addEventListener("change", () => {
    saveSources(dom["settings-show-sources"].checked);
  });
  dom["sidebar-toggle"].addEventListener("click", () => {
    const collapsed = !preferences.get("sidebarCollapsed");
    preferences.set("sidebarCollapsed", collapsed);
    setSidebarCollapsed(state, collapsed);
  });
  dom["settings-slide-preview"].addEventListener("change", () => {
    const { value } = dom["settings-slide-preview"];
    preferences.set("slidePreview", value === "auto" ? null : value === "true");
    applySlidePreview(state);
  });
  dom["settings-shortcuts"].addEventListener("change", () => {
    preferences.set("shortcuts", dom["settings-shortcuts"].checked);
    state.deps.cardHost.refreshShortcuts(preferences.get("shortcuts"));
  });
  dom["question-order"].addEventListener("change", () => {
    const { value } = dom["question-order"];
    if (!isOneOf(questionOrders, value)) return;
    preferences.set("questionOrder", value);
    refreshStudy();
  });
  dom["theme-toggle"].addEventListener("click", () => {
    preferences.set("theme", toggledChoice(preferences.get("theme"), state.darkScheme.matches));
    applyTheme(state);
  });
  dom["settings-theme"].addEventListener("change", () => {
    const { value } = dom["settings-theme"];
    if (!isOneOf(themeChoices, value)) return;
    preferences.set("theme", value);
    applyTheme(state);
  });
}

function bindReviewPauseEvents(deps: LayoutDeps): void {
  const { dom, preferences } = deps;
  const setPaused = (paused: boolean) => {
    preferences.set("reviewsPaused", paused);
    applyReviewPause(deps);
  };
  dom["settings-pause-reviews"].addEventListener("change", () => {
    setPaused(dom["settings-pause-reviews"].checked);
  });
  dom["reviews-pause-toggle"].addEventListener("click", () => {
    setPaused(!preferences.get("reviewsPaused"));
  });
}

function bindNavigationEvents(state: LayoutState): void {
  const { dispatchView, requestLeaveMode } = state.deps;
  for (const button of state.modeButtons) {
    const mode = button.dataset["mode"];
    if (!isOneOf(modes, mode)) continue;
    button.addEventListener("click", () => {
      const go = () => {
        dispatchView({ type: "set-mode", mode });
      };
      if (requestLeaveMode) requestLeaveMode(mode, go);
      else go();
    });
  }
  state.filters.lectures.onSelectionChange(lectures => {
    dispatchView({ type: "set-lectures", lectures });
  });
  state.filters.origins.onSelectionChange(origins => {
    dispatchView({ type: "set-origins", origins });
  });
  state.filters.papers.onSelectionChange(papers => {
    dispatchView({ type: "set-papers", papers });
  });
}

function bindMediaEvents(state: LayoutState): void {
  state.narrowScreen.addEventListener("change", () => {
    state.deps.dom["filter-panel"].open = !state.narrowScreen.matches;
  });
  state.desktopSlideScreen.addEventListener("change", () => {
    if (state.deps.preferences.get("slidePreview") === null) applySlidePreview(state);
  });
  state.darkScheme.addEventListener("change", () => {
    applyTheme(state);
  });
}

const filterMenus = (dom: Dom) => [dom["lecture-filter"], dom["origin-filter"], dom["paper-filter"]];

/** A menu left open inside a hidden or collapsed filter panel would reappear open. */
function closeFilterMenus(dom: Dom): void {
  for (const menu of filterMenus(dom)) menu.open = false;
}

function createFilters(dom: Dom): LayoutState["filters"] {
  const filters = {
    lectures: createFilterGroup(dom["lecture-filter"], "All lectures"),
    origins: createFilterGroup(dom["origin-filter"], "All question origins"),
    papers: createFilterGroup(dom["paper-filter"], "All exam papers")
  };
  filters.origins.showOptions(originOptions);
  bindDropdownBehavior(filterMenus(dom));
  dom["filter-panel"].addEventListener("toggle", () => {
    if (!dom["filter-panel"].open) closeFilterMenus(dom);
  });
  return filters;
}

export function createLayoutUi(deps: LayoutDeps): LayoutUi {
  const state: LayoutState = {
    deps,
    filters: createFilters(deps.dom),
    modeButtons: queryAll(deps.dom.quiz.ownerDocument, "[data-mode]", HTMLButtonElement),
    narrowScreen: window.matchMedia("(max-width: 47rem)"),
    desktopSlideScreen: window.matchMedia("(min-width: 64rem)"),
    darkScheme: window.matchMedia("(prefers-color-scheme: dark)"),
    filterBank: null
  };
  return {
    renderChrome: view => {
      renderChrome(state, view);
    },
    updateTotals: view => {
      updateTotals(deps.dom, view);
    },
    showConfiguredBank: (bank, report) => {
      showConfiguredBank(state, bank, report);
    },
    autoSlidePreview: () => autoSlidePreview(state),
    adaptFilters: () => {
      deps.dom["filter-panel"].open = !state.narrowScreen.matches;
    },
    applyPreferences: () => {
      setSidebarCollapsed(state, deps.preferences.get("sidebarCollapsed"));
      setQuestionSourcesOpen(deps.dom, deps.preferences.get("sourcesOpen"));
      applySlidePreview(state);
      deps.cardHost.refreshShortcuts(deps.preferences.get("shortcuts"));
      deps.dom["question-order"].value = deps.preferences.get("questionOrder");
      applyTheme(state);
    },
    applyExternalPreference: name => {
      applyExternalPreference(state, name);
    },
    bindPreferenceEvents() {
      bindPreferenceEvents(state);
      bindReviewPauseEvents(deps);
    },
    bindNavigationEvents() {
      bindNavigationEvents(state);
    },
    bindMediaEvents() {
      bindMediaEvents(state);
    }
  };
}
