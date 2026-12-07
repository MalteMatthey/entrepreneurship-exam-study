import { readFile } from "node:fs/promises";
import {
  test as base,
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
  type Request
} from "@playwright/test";
import { baseUrl } from "./base-url.ts";
export { expectFilterSelection, setFilter, toggleFilter } from "./filters.ts";
import {
  KEYS,
  ORIGIN,
  chooseFile,
  copiedText,
  deviceKey,
  downloadJSON,
  encodeStorageId,
  localStorageKeys,
  readServerProgress,
  requireValue,
  sessionStorageKeys,
  stubClipboard,
  verifyProgressRequest,
  type ServerProgress,
  type StoredProgress
} from "./storage-helpers.ts";

export {
  KEYS,
  ORIGIN,
  chooseFile,
  copiedText,
  deviceKey,
  downloadJSON,
  encodeStorageId,
  expect,
  localStorageKeys,
  requireValue,
  sessionStorageKeys,
  stubClipboard,
  type Page,
  type Request,
  type ServerProgress,
  type StoredProgress
};

/** Tuesday 1 December 2026, 10:00 in Berlin: ten days before the exam on 11 December 2026. */
export const NOW = new Date("2026-12-01T10:00:00+01:00");
const RANDOM_SEED = 20_261_201;

export type Mode = "practice" | "exam" | "parked" | "history" | "settings";

export interface Question {
  id: string;
  lecture: number;
  kind: "original" | "generated" | "lecture" | "recording";
  stem: string;
  options: string[];
  answer: number | null;
  explanation: string;
  page: number | null;
  paper?: string;
  number?: number | string;
  selfAssess?: boolean;
  ungraded?: boolean;
}

export interface Bank {
  schemaVersion: number;
  id: string;
  revision?: string;
  questions: Question[];
}

export interface CourseInfo {
  id: string;
  title: string;
  examDate: string | null;
  paperNames: Record<string, string>;
  optionalPapers?: string[];
  sourceFiles: { slides: Record<string, string>; papers: Record<string, string> };
  explanationOverrides?: Record<string, string>;
}

export interface Sample {
  id: string;
  stem: string;
  options: string[];
  answer: number;
  explanation: string;
}

export interface Card {
  id: string;
  sample: number;
  stem: string;
  options: string[];
  answer: number | null;
  explanation: string;
  question: Question;
}

export interface StudyData {
  bank: Bank;
  course: CourseInfo;
  variants: Record<string, Sample[]>;
  cards: Card[];
  defaultQuestionCount: number;
}

let studyDataPromise: Promise<StudyData> | undefined;

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(new URL(path, baseUrl));
  if (!response.ok) throw new Error(`${path} returned HTTP ${String(response.status)}`);
  return (await response.json()) as T;
}

function buildCards(bank: Bank, variants: Record<string, Sample[]>): Card[] {
  return bank.questions.flatMap((question): Card[] => [
    { ...question, sample: 1, question },
    ...(variants[question.id] ?? []).map((sample, index) => ({
      id: question.id,
      sample: index + 2,
      stem: sample.stem,
      options: sample.options,
      answer: sample.answer,
      explanation: sample.explanation,
      question
    }))
  ]);
}

export function studyData(): Promise<StudyData> {
  studyDataPromise ??= (async () => {
    const courseUrl = new URL("../../content/courses/tum-entrepreneurship/course.json", import.meta.url);
    const [bank, variants, courseText] = await Promise.all([
      fetchJson<Bank>("/questions.json"),
      fetchJson<Record<string, Sample[]>>("/variants_patch.json"),
      readFile(courseUrl, "utf8")
    ]);
    const course = JSON.parse(courseText) as CourseInfo;
    const defaultQuestionCount = bank.questions.filter(
      question => !course.optionalPapers?.includes(question.paper ?? "")
    ).length;
    return { bank, course, variants, cards: buildCards(bank, variants), defaultQuestionCount };
  })();
  return studyDataPromise;
}

export async function prepareContext(context: BrowserContext, { tourSeen = true } = {}) {
  await context.clock.install({ time: NOW });
  await context.addInitScript(seed => {
    let state = seed >>> 0;
    Math.random = () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let value = state;
      value = Math.imul(value ^ (value >>> 15), value | 1);
      value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
      return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
  }, RANDOM_SEED);
  if (tourSeen) {
    await context.addInitScript(key => {
      try {
        localStorage.setItem(key, "seen");
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
    }, KEYS.tour);
  }
}

export const test = base.extend<{ tourSeen: boolean }>({
  tourSeen: [true, { option: true }],
  context: async ({ context, tourSeen }, use) => {
    await prepareContext(context, { tourSeen });
    await use(context);
  }
});

export const isProgressCall = (url: string) => new URL(url).pathname === "/api/progress";

async function waitUntilSynced(page: Page, navigate: () => Promise<unknown>) {
  const firstSync = page.waitForResponse(
    response => isProgressCall(response.url()) && response.request().method() === "GET"
  );
  await navigate();
  await firstSync;
  await expect(page.getByRole("banner").getByRole("button", { name: "Copy resume link" })).toBeVisible();
  await expect(page.locator("#sync-status")).toHaveText("Progress synced.");
}

export const openApp = (page: Page, url = "/") => waitUntilSynced(page, () => page.goto(url));
export const reloadApp = (page: Page) => waitUntilSynced(page, () => page.reload());
export const reloadedBy = (page: Page, action: () => Promise<unknown>) =>
  waitUntilSynced(page, () => Promise.all([page.waitForEvent("load"), action()]));

export async function openInNewBrowser(browser: Browser, url = "/") {
  const context = await browser.newContext();
  await prepareContext(context);
  const page = await context.newPage();
  await openApp(page, url);
  return { context, page };
}

const modePatterns: Record<Mode, RegExp> = {
  practice: /^Study$/,
  exam: /^Exam/,
  parked: /^Parked/,
  history: /^Progress$/,
  settings: /^Settings$/
};

export const modeButton = (page: Page, mode: Mode) =>
  page.getByRole("navigation", { name: "Study mode" }).getByRole("button", { name: modePatterns[mode] });

export async function switchMode(page: Page, mode: Mode) {
  const button = modeButton(page, mode);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

export async function openDevices(page: Page) {
  await page.getByRole("button", { name: "Devices" }).click();
  await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
  await expect(page.locator("#progress-tools")).toHaveJSProperty("open", true);
}

function matchCardByOrigin(matches: Card[], origin: string, paperNames: Record<string, string>): Card[] {
  if (new Set(matches.map(card => card.id)).size <= 1) return matches;
  return matches.filter(
    ({ question }) =>
      question.kind !== "original" ||
      (origin.includes(paperNames[question.paper ?? ""] ?? String(question.paper)) &&
        origin.endsWith(`Q${String(question.number)}`))
  );
}

export async function currentCard(page: Page): Promise<Card> {
  await expect(page.locator("#question-view")).toBeVisible();
  await expect(page.locator("#question-title")).not.toBeEmpty();
  const shown = await page.evaluate(() => ({
    stem: document.getElementById("question-title")?.textContent ?? "",
    origin: document.getElementById("origin")?.textContent ?? "",
    options: [...document.querySelectorAll<HTMLElement>("#choices button[data-answer]")].map(button => ({
      index: Number(button.dataset.answer),
      text: button.querySelector(".choice-text")?.textContent ?? ""
    }))
  }));
  const { cards, course } = await studyData();
  const byContent = cards.filter(
    card =>
      card.stem === shown.stem &&
      shown.options.length === card.options.length &&
      shown.options.every(({ index, text }) => card.options[index] === text)
  );
  const matches = matchCardByOrigin(byContent, shown.origin, course.paperNames);
  const [card] = matches;
  if (!card || new Set(matches.map(match => match.answer)).size > 1) {
    throw new Error(`Cannot identify displayed card "${shown.stem}" (${String(matches.length)} candidates)`);
  }
  return card;
}

export const choice = (page: Page, index: number) => page.locator(`#choices button[data-answer="${String(index)}"]`);

export async function answer(page: Page, outcome: "correct" | "incorrect" = "correct") {
  const card = await currentCard(page);
  if (card.answer === null || !card.options.length) throw new Error(`${card.id} has no graded options`);
  const index = outcome === "correct" ? card.answer : card.options.findIndex((_, option) => option !== card.answer);
  await choice(page, index).click();
  await expect(page.locator("#feedback")).toBeVisible();
  return card;
}

export async function nextQuestion(page: Page) {
  await page.getByRole("button", { name: "Next question" }).click();
  await expect(page.locator("#feedback")).toBeHidden();
}

export async function advanceUntil(page: Page, wanted: (card: Card) => boolean, limit = 30) {
  for (let step = 0; step < limit; step += 1) {
    const card = await currentCard(page);
    if (wanted(card)) return card;
    if (card.options.length) {
      await choice(page, card.answer ?? 0).click();
    } else {
      await page.getByRole("button", { name: "Reveal expected response" }).click();
      const knewIt = page.getByRole("button", { name: "I knew it" });
      if (await knewIt.isVisible()) {
        await knewIt.click();
        continue;
      }
    }
    await nextQuestion(page);
  }
  throw new Error(`No matching card within ${String(limit)} cards`);
}

export const displayedOrder = (page: Page) =>
  page
    .locator("#choices button[data-answer]")
    .evaluateAll(buttons => buttons.map(button => Number((button as HTMLElement).dataset.answer)));

export async function expectExplanation(page: Page, card: Card, order?: number[]) {
  const { course } = await studyData();
  const baseText = course.explanationOverrides?.[card.id] ?? card.explanation;
  if (!/\b[Oo]ptions? [A-E]\b/.test(baseText)) {
    await expect(page.locator("#explanation")).toHaveText(baseText);
    return;
  }
  if (!order) throw new Error(`${card.id} refers to answer letters; pass the displayed option order`);
  const position = (letter: string) => order.indexOf(letter.charCodeAt(0) - 65) + 1;
  const expected = baseText.replace(
    /(\b[Oo]ptions? )([A-E])(?: (and|or) ([A-E]))?\b/g,
    (text: string, ...groups: [string, string, string | undefined, string | undefined, number, string]) => {
      const [label, first, join, second] = groups;
      return !position(first) || (second && !position(second))
        ? text
        : `${label}${String(position(first))}${second ? ` ${String(join)} ${String(position(second))}` : ""}`;
    }
  );
  await expect(page.locator("#explanation")).toHaveText(expected);
}

export async function expectNoHorizontalOverflow(page: Page) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth
  }));
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
}

export async function expectChoiceRowGeometry(page: Page, expected: { vertical: number; horizontal: number }) {
  const button = page.locator("#choices button.choice-row").first();
  await expect(button).toBeVisible();
  const padding = await button.evaluate(element => {
    const computed = getComputedStyle(element);
    return {
      top: Number.parseFloat(computed.paddingTop),
      bottom: Number.parseFloat(computed.paddingBottom),
      left: Number.parseFloat(computed.paddingLeft),
      right: Number.parseFloat(computed.paddingRight)
    };
  });
  expect(padding.top).toBeCloseTo(expected.vertical, 2);
  expect(padding.bottom).toBeCloseTo(expected.vertical, 2);
  expect(padding.left).toBeCloseTo(expected.horizontal, 2);
  expect(padding.right).toBeCloseTo(expected.horizontal, 2);
  const box = requireValue(await button.boundingBox(), "choice button bounding box");
  const viewport = requireValue(page.viewportSize(), "viewport size");
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
}

export async function progressKey(page: Page, bankId?: string) {
  const id = bankId ?? (await studyData()).bank.id;
  return `${KEYS.profilePrefix}${await deviceKey(page)}/${encodeStorageId(id)}`;
}

export async function savedProgress(page: Page, suffix = "") {
  const key = (await progressKey(page)) + suffix;
  return page.evaluate((storageKey): StoredProgress | null => {
    const stored = localStorage.getItem(storageKey);
    if (stored === null) return null;
    const parsed: unknown = JSON.parse(stored);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("Stored progress was not a JSON object");
    }
    return parsed;
  }, key);
}

export async function progressSavesSettled(page: Page) {
  await page.evaluate(name => navigator.locks.request(name, () => undefined), await progressKey(page));
}

export async function serverProgress(request: APIRequestContext, key: string): Promise<ServerProgress> {
  return readServerProgress(request, key, (await studyData()).bank);
}

export async function expectProgressRequest(request: Request, key: string, method: "GET" | "PUT") {
  await verifyProgressRequest(request, key, method, (await studyData()).bank);
}
