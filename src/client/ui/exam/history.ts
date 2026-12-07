import type { ExamAttempt } from "../../../shared/exams.ts";
import { formatExamDate } from "../../core/exam/review.ts";
import { formatDurationLabel } from "../../core/exam/session.ts";
import { makeEl } from "./dom.ts";

function makeHistoryMeta(doc: Document, attempt: ExamAttempt): HTMLDivElement {
  const meta = makeEl(doc, "div", "exam-history-meta");
  meta.append(
    makeEl(doc, "span", undefined, formatExamDate(attempt.completedAt)),
    makeEl(
      doc,
      "span",
      undefined,
      `${formatDurationLabel(attempt.elapsedSec)} / ${formatDurationLabel(attempt.durationSec)}`
    )
  );
  const overtime = Math.max(0, attempt.elapsedSec - attempt.durationSec);
  if (overtime > 0)
    meta.append(makeEl(doc, "span", "exam-overtime-badge", `+${formatDurationLabel(overtime)} overtime`));
  return meta;
}

export function makeHistoryRow(doc: Document, attempt: ExamAttempt, onOpen: (id: string) => void): HTMLLIElement {
  const li = makeEl(doc, "li");
  const button = makeEl(doc, "button", "exam-history-button");
  button.type = "button";
  button.dataset["examId"] = attempt.id;
  button.addEventListener("click", () => {
    onOpen(attempt.id);
  });
  const left = makeEl(doc, "div");
  left.append(makeEl(doc, "div", "exam-history-title", attempt.label), makeHistoryMeta(doc, attempt));
  const percent = attempt.total > 0 ? Math.round((attempt.score / attempt.total) * 100) : 0;
  const right = makeEl(doc, "div", "exam-history-score");
  right.append(
    makeEl(doc, "strong", undefined, `${String(attempt.score)}/${String(attempt.total)}`),
    makeEl(doc, "span", undefined, `${String(percent)}%`)
  );
  button.append(left, right);
  li.append(button);
  return li;
}

export function buildHistorySection(doc: Document): {
  readonly section: HTMLElement;
  readonly historyEmpty: HTMLParagraphElement;
  readonly historyList: HTMLUListElement;
} {
  const section = makeEl(doc, "section", "exam-history");
  const head = makeEl(doc, "div", "exam-history-head");
  head.append(makeEl(doc, "h3", undefined, "Past exams"));
  const historyEmpty = makeEl(
    doc,
    "p",
    "settings-note",
    "No completed exams yet. Finished exams sync across your devices."
  );
  const historyList = makeEl(doc, "ul", "exam-history-list");
  historyList.id = "exam-history-list";
  section.append(head, historyEmpty, historyList);
  return { section, historyEmpty, historyList };
}
