import {
  emptyDict,
  invalid,
  isArrayOf,
  isBoolean,
  isCount,
  isInteger,
  isObject,
  isOneOf,
  isString,
  ok,
  type Dict,
  type Result
} from "../../shared/decode.ts";
import type { BankIndex } from "./bank.ts";
import {
  questionKinds,
  questionOrders,
  type Draft,
  type Feedback,
  type HistorySort,
  type Mode,
  type ParkedSort,
  type QuestionOrder,
  type Session,
  type SessionItem,
  type TabView
} from "./types.ts";

export const historySorts: readonly HistorySort[] = [
  "recent",
  "most-attempts",
  "fewest-attempts",
  "accuracy",
  "due",
  "lecture"
];
export const parkedSorts: readonly ParkedSort[] = ["recent", "oldest", "lecture", "attempts"];
const restoredModes: readonly Mode[] = ["exam", "parked", "history", "settings"];
export const parkedOriginChoices = ["all", ...questionKinds] as const;
const viewFields = [
  "day",
  "mode",
  "lectures",
  "origins",
  "papers",
  "historySort",
  "parkedSort",
  "sessions",
  "drafts",
  "pendingPeeks"
] as const;

type ViewBank = Pick<BankIndex, "revision" | "signatures" | "lectureValues" | "paperValues">;

export function createTabView(): TabView {
  return {
    day: "",
    mode: "practice",
    lectures: [],
    origins: [],
    papers: [],
    historySort: "recent",
    parkedSort: "recent",
    sessions: {},
    drafts: emptyDict(),
    pendingPeeks: emptyDict()
  };
}

function optionalField<T, K extends keyof T>(
  target: T,
  key: K,
  value: unknown,
  guard: (value: unknown) => value is Exclude<T[K], undefined>
): boolean {
  if (value === undefined) return true;
  if (!guard(value)) return false;
  target[key] = value;
  return true;
}

const isIndexList = (value: unknown): value is number[] => isArrayOf(value, isInteger);
const isIntegerOrNull = (value: unknown): value is number | null => value === null || isInteger(value);
const isStringOrNull = (value: unknown): value is string | null => value === null || isString(value);
const isQuestionOrder = (value: unknown): value is QuestionOrder => isOneOf(questionOrders, value);

function decodeSessionItem(value: unknown): SessionItem | null {
  if (!isObject(value) || !isString(value["id"]) || !isBoolean(value["retry"])) return null;
  const item: SessionItem = { id: value["id"], retry: value["retry"] };
  const valid = [
    optionalField(item, "optionOrder", value["optionOrder"], isIndexList),
    optionalField(item, "sampleNumber", value["sampleNumber"], isInteger)
  ];
  return valid.every(Boolean) ? item : null;
}

function decodeFeedback(value: unknown): Result<Feedback | null> {
  if (value === null || value === undefined) return ok(null);
  if (!isObject(value) || !isString(value["title"])) return invalid("feedback needs a title");
  const feedback: Feedback = { title: value["title"] };
  const valid = [
    optionalField(feedback, "schedule", value["schedule"], isString),
    optionalField(feedback, "hard", value["hard"], isBoolean),
    optionalField(feedback, "assisted", value["assisted"], isBoolean),
    optionalField(feedback, "awaitingSelfRating", value["awaitingSelfRating"], isBoolean),
    optionalField(feedback, "sample", value["sample"], isInteger)
  ];
  return valid.every(Boolean) ? ok(feedback) : invalid("feedback has an invalid field");
}

function decodeSessionCore(value: unknown): Session | null {
  if (!isObject(value) || !Array.isArray(value["items"]) || !isCount(value["index"])) return null;
  const items = value["items"].map(decodeSessionItem).filter(item => item !== null);
  const selected = value["selected"] ?? null;
  const feedback = decodeFeedback(value["feedback"]);
  if (items.length !== value["items"].length || !isIntegerOrNull(selected) || !feedback.ok) return null;
  return { items, index: value["index"], selected, feedback: feedback.value };
}

function decodeSession(value: unknown): Session | null {
  const session = decodeSessionCore(value);
  if (!session || !isObject(value)) return null;
  const valid = [
    optionalField(session, "questionOrder", value["questionOrder"], isQuestionOrder),
    optionalField(session, "reviewsWerePaused", value["reviewsWerePaused"], isBoolean),
    optionalField(session, "openPeekId", value["openPeekId"], isStringOrNull),
    optionalField(session, "response", value["response"], isString)
  ];
  return valid.every(Boolean) ? session : null;
}

function restoreSessions(value: unknown): Dict<Session> {
  const sessions: Dict<Session> = {};
  for (const [key, saved] of Object.entries(isObject(value) ? value : {})) {
    const session = key === "parked" || key.startsWith("practice/") ? decodeSession(saved) : null;
    if (session) sessions[key] = session;
  }
  return sessions;
}

function decodeDraft(value: unknown, signature: string): Draft | null {
  if (!isObject(value) || !isString(value["text"])) return null;
  const { updatedAt, writer } = value;
  return {
    text: value["text"],
    cleared: Boolean(value["cleared"]),
    updatedAt: typeof updatedAt === "number" && Number.isFinite(updatedAt) ? updatedAt : 0,
    writer: isString(writer) ? writer : "",
    signature: isString(value["signature"]) ? value["signature"] : signature
  };
}

function restoreDrafts(value: unknown, signatureIfUnchanged: (id: string) => string | null): Dict<Draft> {
  const drafts = emptyDict<Draft>();
  for (const [id, saved] of Object.entries(isObject(value) ? value : {})) {
    const signature = signatureIfUnchanged(id);
    const draft = signature === null ? null : decodeDraft(saved, signature);
    if (draft) drafts[id] = draft;
  }
  return drafts;
}

function restorePeeks(value: unknown, signatureIfUnchanged: (id: string) => string | null): Dict<true> {
  const peeks = emptyDict<true>();
  for (const id of Object.keys(isObject(value) ? value : {})) if (signatureIfUnchanged(id) !== null) peeks[id] = true;
  return peeks;
}

// Canonical order keeps session keys independent of selection order.
export function orderedSelection<T extends string>(allowed: readonly T[], candidates: readonly string[]): T[] | null {
  if (!candidates.every(candidate => isOneOf(allowed, candidate))) return null;
  return allowed.filter(value => candidates.includes(value));
}

function restoreSelection<T extends string>(allowed: readonly T[], saved: unknown): T[] {
  return (isArrayOf(saved, isString) ? orderedSelection(allowed, saved) : null) ?? [];
}

type Filters = Pick<TabView, "mode" | "lectures" | "origins" | "papers">;

function restoreFilters(saved: Readonly<Dict<unknown>>, bank: ViewBank): Filters {
  const { mode } = saved;
  return {
    mode: isOneOf(restoredModes, mode) ? mode : "practice",
    lectures: restoreSelection(bank.lectureValues, saved["lectures"]),
    origins: restoreSelection(questionKinds, saved["origins"]),
    papers: restoreSelection(bank.paperValues, saved["papers"])
  };
}

function unchangedSignatures(saved: Readonly<Dict<unknown>>, bank: ViewBank) {
  const previous = isObject(saved["questionSignatures"]) ? saved["questionSignatures"] : emptyDict();
  return (id: string): string | null => {
    if (!Object.hasOwn(bank.signatures, id) || !Object.hasOwn(previous, id)) return null;
    const signature = bank.signatures[id];
    return signature !== undefined && previous[id] === signature ? signature : null;
  };
}

export function restoreTabView(value: unknown, bank: ViewBank): TabView {
  if (!isObject(value) || value["bankRevision"] !== bank.revision) return createTabView();
  const signatureIfUnchanged = unchangedSignatures(value, bank);
  const { day, historySort, parkedSort } = value;
  return {
    day: isString(day) ? day : "",
    ...restoreFilters(value, bank),
    historySort: isOneOf(historySorts, historySort) ? historySort : "recent",
    parkedSort: isOneOf(parkedSorts, parkedSort) ? parkedSort : "recent",
    sessions: restoreSessions(value["sessions"]),
    drafts: restoreDrafts(value["drafts"], signatureIfUnchanged),
    pendingPeeks: restorePeeks(value["pendingPeeks"], signatureIfUnchanged)
  };
}

export interface FirstRunTourInput {
  readonly hasQuestions: boolean;
  readonly tourWasOpened: boolean;
  readonly tourSeen: boolean;
  readonly hasInvalidResumeLink: boolean;
}

export function shouldOpenFirstRunTour(input: FirstRunTourInput): boolean {
  return input.hasQuestions && !input.tourWasOpened && !input.tourSeen && !input.hasInvalidResumeLink;
}

export function tabViewText(view: TabView, bank: Pick<BankIndex, "revision" | "signatures">): string {
  const fields = Object.fromEntries(viewFields.map(field => [field, view[field]]));
  return JSON.stringify({ ...fields, bankRevision: bank.revision, questionSignatures: bank.signatures });
}
