import type { ExamAttempt } from "../../../shared/exams.ts";
import type { BankIndex } from "../../core/bank.ts";
import {
  buildExamReview,
  formatExamDate,
  type ExamReviewFilter,
  type ExamReviewItem,
  type ExamReviewOption,
  type ExamReviewSummary
} from "../../core/exam/review.ts";
import type { CourseLabels } from "../../core/labels.ts";
import type { Citations, SourceLink } from "../../core/sources.ts";
import { makeEl } from "./dom.ts";

export interface ExamReviewCallbacks {
  readonly onBack: () => void;
  readonly onFilterChange: (filter: ExamReviewFilter) => void;
}

export interface ExamReviewViewHost {
  readonly root: HTMLElement;
  readonly title: HTMLHeadingElement;
  render(attempt: ExamAttempt, bank: BankIndex, filter: ExamReviewFilter): void;
}

function makeMetric(doc: Document, label: string, value: string, valueClass?: string): HTMLDivElement {
  const wrap = makeEl(doc, "div");
  wrap.append(makeEl(doc, "dt", undefined, label), makeEl(doc, "dd", valueClass, value));
  return wrap;
}

function makeScoreMetrics(doc: Document, summary: ExamReviewSummary): HTMLDListElement {
  const metrics = makeEl(doc, "dl", "exam-score-metrics");
  metrics.append(
    makeMetric(doc, "Correct", String(summary.correctCount), "exam-metric-correct"),
    makeMetric(doc, "Wrong", String(summary.wrongCount), summary.wrongCount > 0 ? "exam-metric-wrong" : undefined),
    makeMetric(
      doc,
      "Unanswered",
      String(summary.unansweredCount),
      summary.unansweredCount > 0 ? "exam-metric-wrong" : undefined
    ),
    makeMetric(doc, "Time", `${summary.elapsedLabel} / ${summary.durationLabel}`)
  );
  if (summary.overtimeLabel) metrics.append(makeMetric(doc, "Overtime", summary.overtimeLabel, "exam-metric-wrong"));
  return metrics;
}

function makeScoreCard(doc: Document, summary: ExamReviewSummary): HTMLElement {
  const card = makeEl(doc, "section", "exam-score-card");
  card.setAttribute("aria-label", "Exam score");
  const hero = makeEl(doc, "div", "exam-score-hero");
  const scoreWrap = makeEl(doc, "div");
  const scoreNum = makeEl(doc, "span", "exam-score-number", `${String(summary.score)} / ${String(summary.total)}`);
  scoreNum.id = "exam-review-score";
  const pct = makeEl(doc, "span", "exam-score-percent", `${String(summary.percent)}%`);
  pct.id = "exam-review-percent";
  scoreWrap.append(scoreNum, pct);
  hero.append(scoreWrap, makeEl(doc, "span", "exam-topbar-label", formatExamDate(summary.completedAt)));

  const bar = makeEl(doc, "div", "exam-score-bar");
  bar.setAttribute("aria-hidden", "true");
  const fill = makeEl(doc, "div", "exam-score-bar-fill");
  fill.style.width = `${String(summary.percent)}%`;
  bar.append(fill);

  card.append(hero, bar, makeScoreMetrics(doc, summary));
  return card;
}

function makeSourceAnchor(doc: Document, source: SourceLink): HTMLAnchorElement {
  const link = makeEl(doc, "a", "source-link", source.label);
  link.href = source.href;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function makeSourcesRow(doc: Document, citations: Citations): HTMLDivElement | null {
  const links: SourceLink[] = [];
  if (citations.lecture.kind === "link") links.push(citations.lecture.link);
  if (citations.examPage) links.push(citations.examPage);
  if (citations.keyPage) links.push(citations.keyPage);
  if (links.length === 0) return null;
  const row = makeEl(doc, "div", "exam-review-sources");
  row.append(...links.map(link => makeSourceAnchor(doc, link)));
  return row;
}

function optionStatusLabel(option: ExamReviewOption): string {
  if (option.isCorrect && option.isSelected) return "Your answer · Correct";
  if (option.isCorrect) return "Correct answer";
  if (option.isSelected) return "Your answer";
  return "";
}

function makeReviewOption(doc: Document, option: ExamReviewOption): HTMLDivElement {
  const cls = option.isCorrect
    ? "choice-row choice-correct"
    : option.isSelected
      ? "choice-row choice-incorrect"
      : "choice-row";
  const row = makeEl(doc, "div", cls);
  const letter = makeEl(doc, "span", "choice-letter", String(option.position));
  letter.setAttribute("aria-hidden", "true");
  row.append(
    letter,
    makeEl(doc, "span", "choice-text", option.text),
    makeEl(doc, "span", "choice-status", optionStatusLabel(option))
  );
  return row;
}

function outcomeLabel(item: ExamReviewItem): string {
  switch (item.outcome) {
    case "correct":
      return "Correct";
    case "incorrect":
      return "Wrong";
    case "unanswered":
      return "Unanswered";
  }
}

function makeReviewFigure(doc: Document, item: ExamReviewItem): HTMLElement | null {
  if (!item.figure) return null;
  const figure = makeEl(doc, "figure", "question-figure");
  const img = makeEl(doc, "img");
  img.src = item.figure;
  img.alt = item.figureAlt;
  img.decoding = "async";
  figure.append(img);
  if (item.figureCaption) figure.append(makeEl(doc, "figcaption", undefined, item.figureCaption));
  return figure;
}

function makeReviewCard(doc: Document, item: ExamReviewItem): HTMLLIElement {
  const li = makeEl(doc, "li", "exam-review-item");
  li.dataset["outcome"] = item.outcome;
  const head = makeEl(doc, "div", "exam-review-item-head");
  const metaParts = [`Q${String(item.number)}`, item.origin, item.lecture, item.sampleLabel].filter(Boolean);
  const pill = makeEl(doc, "span", "exam-outcome-pill", outcomeLabel(item));
  pill.dataset["outcome"] = item.outcome;
  head.append(makeEl(doc, "span", undefined, metaParts.join(" · ")), pill);
  li.append(head, makeEl(doc, "p", "exam-review-stem", item.stem));
  if (!item.available) return li;

  const figure = makeReviewFigure(doc, item);
  if (figure) li.append(figure);
  const optionsWrap = makeEl(doc, "div", "exam-review-options");
  optionsWrap.append(...item.options.map(option => makeReviewOption(doc, option)));
  li.append(optionsWrap);
  if (item.explanation) li.append(makeEl(doc, "p", "exam-review-explanation", item.explanation));
  const sources = item.citations ? makeSourcesRow(doc, item.citations) : null;
  if (sources) li.append(sources);
  return li;
}

function buildReviewToolbar(doc: Document, onFilterChange: (filter: ExamReviewFilter) => void) {
  const toolbar = makeEl(doc, "div", "exam-review-toolbar");
  const group = makeEl(doc, "div", "exam-review-filters");
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Filter review questions");
  const allBtn = makeEl(doc, "button");
  allBtn.type = "button";
  allBtn.dataset["examReviewFilter"] = "all";
  allBtn.addEventListener("click", () => {
    onFilterChange("all");
  });
  const wrongBtn = makeEl(doc, "button");
  wrongBtn.type = "button";
  wrongBtn.dataset["examReviewFilter"] = "wrong";
  wrongBtn.addEventListener("click", () => {
    onFilterChange("wrong");
  });
  group.append(allBtn, wrongBtn);
  toolbar.append(group);
  return { toolbar, allBtn, wrongBtn };
}

export function createExamReviewView(
  doc: Document,
  course: CourseLabels,
  callbacks: ExamReviewCallbacks
): ExamReviewViewHost {
  const root = makeEl(doc, "div");
  const head = makeEl(doc, "div", "exam-review-head");
  const backButton = makeEl(doc, "button", "sources-toggle", "Back to Exam");
  backButton.id = "exam-review-back";
  backButton.type = "button";
  backButton.addEventListener("click", () => {
    callbacks.onBack();
  });
  head.append(backButton);

  const title = makeEl(doc, "h2", "empty-title");
  title.id = "exam-review-title";
  title.tabIndex = -1;
  title.style.marginTop = "0.65rem";
  const scoreSlot = makeEl(doc, "div");
  const { toolbar, allBtn, wrongBtn } = buildReviewToolbar(doc, callbacks.onFilterChange);
  const emptyNote = makeEl(doc, "p", "settings-note", "All questions were answered correctly.");
  emptyNote.hidden = true;
  const list = makeEl(doc, "ul", "exam-review-list");
  list.id = "exam-review-list";
  root.append(head, title, scoreSlot, toolbar, emptyNote, list);

  return {
    root,
    title,
    render: (attempt, bank, filter) => {
      const review = buildExamReview(attempt, bank, course, filter);
      const wrongTotal = review.summary.wrongCount + review.summary.unansweredCount;
      title.textContent = review.summary.label;
      scoreSlot.replaceChildren(makeScoreCard(doc, review.summary));
      allBtn.textContent = `All (${String(review.totalItems)})`;
      allBtn.setAttribute("aria-pressed", String(filter === "all"));
      wrongBtn.textContent = `Wrong & unanswered (${String(wrongTotal)})`;
      wrongBtn.setAttribute("aria-pressed", String(filter === "wrong"));
      emptyNote.hidden = review.items.length > 0;
      list.hidden = review.items.length === 0;
      list.replaceChildren(...review.items.map(item => makeReviewCard(doc, item)));
    }
  };
}
