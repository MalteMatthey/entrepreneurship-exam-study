import { readFile } from "node:fs/promises";
import { expect, type APIRequestContext, type Download, type Locator, type Page, type Request } from "@playwright/test";
import { baseUrl } from "./base-url.ts";

export const ORIGIN = new URL(baseUrl).origin;

export const KEYS = {
  tour: "tum-entrepreneurship-quick-tour-v2",
  device: "tum-entrepreneurship-device-sync-v1",
  sources: "tum-entrepreneurship-show-sources-v1",
  slidePreview: "tum-entrepreneurship-slide-preview-v1",
  shortcuts: "tum-entrepreneurship-study-shortcuts-v1",
  questionOrder: "tum-entrepreneurship-question-order-v1",
  chartView: "tum-entrepreneurship-chart-view-v1",
  theme: "tum-entrepreneurship-theme-v1",
  sidebar: "tum-entrepreneurship-sidebar-v1",
  profilePrefix: "tum-entrepreneurship-study-profile-v2/",
  customBankPrefix: "tum-entrepreneurship-custom-bank-v2/"
} as const;

export interface StoredProgress {
  records?: Record<string, unknown>;
  questionSignatures?: Record<string, string>;
  reviewSettings?: { mode: string; days: number; retry: boolean; updatedAt?: number };
  sampling?: { enabled: boolean; updatedAt?: number };
  examSamples?: { enabled: boolean; updatedAt?: number };
}

export interface ServerProgress {
  revision: number;
  records: Record<string, { signature: string; record: Record<string, unknown> }>;
  reviewSettings?: { mode: string; days: number; retry: boolean; updatedAt: number };
  sampling?: {
    sampling: { enabled: boolean; updatedAt: number };
    examSamples: { enabled: boolean; updatedAt: number };
  };
  exams?: readonly {
    id: string;
    completedAt: number;
    durationSec: number;
    elapsedSec: number;
    score: number;
    total: number;
    label: string;
    variantMode: string;
    items: readonly unknown[];
  }[];
}

export function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`${label} was not available`);
  return value;
}

export const encodeStorageId = (id: string) =>
  Array.from({ length: id.length }, (_, index) => id.charCodeAt(index).toString(16).padStart(4, "0")).join("");

export const deviceKey = async (page: Page) =>
  requireValue(await page.evaluate(key => localStorage.getItem(key), KEYS.device), "stored device key");

export const localStorageKeys = (page: Page) => page.evaluate(() => Object.keys(localStorage).sort());
export const sessionStorageKeys = (page: Page) => page.evaluate(() => Object.keys(sessionStorage).sort());

export async function readServerProgress(
  request: APIRequestContext,
  key: string,
  bank: { id: string; revision?: string }
): Promise<ServerProgress> {
  const response = await request.get("/api/progress", {
    params: {
      bank: bank.id,
      bankRevision: requireValue(bank.revision, "bank revision"),
      progressVersion: "8"
    },
    headers: { Authorization: `Bearer ${key}` }
  });
  expect(response.status()).toBe(200);
  return (await response.json()) as ServerProgress;
}

export async function verifyProgressRequest(
  request: Request,
  key: string,
  method: "GET" | "PUT",
  bank: { id: string; revision?: string }
) {
  const url = new URL(request.url());
  const revision = requireValue(bank.revision, "bank revision");
  expect(revision.length).toBeGreaterThan(0);
  expect(request.method()).toBe(method);
  expect(url.origin + url.pathname).toBe(`${ORIGIN}/api/progress`);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    bank: bank.id,
    bankRevision: revision,
    progressVersion: "8"
  });
  const headers = await request.allHeaders();
  expect(headers.authorization).toBe(`Bearer ${key}`);
  expect(headers["content-type"]).toBe("application/json");
}

export async function stubClipboard(page: Page, behaviour: "accept" | "reject") {
  await page.addInitScript(mode => {
    const clipboard = {
      writeText: (text: string): Promise<void> => {
        if (mode === "reject") return Promise.reject(new DOMException("Clipboard blocked", "NotAllowedError"));
        (window as unknown as { copiedText: string }).copiedText = text;
        return Promise.resolve();
      }
    };
    Object.defineProperty(Navigator.prototype, "clipboard", { configurable: true, get: () => clipboard });
  }, behaviour);
}

export const copiedText = (page: Page) =>
  page.evaluate(() => (window as unknown as { copiedText?: string }).copiedText ?? "");

export async function downloadJSON(page: Page, trigger: Locator) {
  const [download] = await Promise.all([page.waitForEvent("download"), trigger.click()]);
  return { download, json: JSON.parse(await readFile(await download.path(), "utf8")) as Record<string, unknown> };
}

export interface ProgressCall {
  method: string;
  status: number;
  requestBody: unknown;
}

export async function stubProgress(
  page: Page,
  respond: (method: string, body: unknown) => { status: number; body: unknown }
) {
  const calls: ProgressCall[] = [];
  await page.route("**/api/progress**", async route => {
    const request = route.request();
    const method = request.method();
    const requestBody = method === "PUT" ? (request.postDataJSON() as unknown) : null;
    const reply = respond(method, requestBody);
    calls.push({ method, status: reply.status, requestBody });
    await route.fulfill({ status: reply.status, contentType: "application/json", body: JSON.stringify(reply.body) });
  });
  return calls;
}

export const expectCalls = (calls: ProgressCall[], expected: { method: string; status: number }[], message?: string) =>
  expect.poll(() => calls.map(({ method, status }) => ({ method, status })), message).toEqual(expected);

function deferredSignal() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function holdProgressGet(page: Page, bankId: string) {
  const held = deferredSignal();
  const release = deferredSignal();
  await page.route("**/api/progress?**", async route => {
    const request = route.request();
    if (request.method() === "GET" && new URL(request.url()).searchParams.get("bank") === bankId) {
      held.resolve();
      await release.promise;
    }
    await route.fallback();
  });
  return { held: held.promise, release: release.resolve };
}

const brokenOriginal = "{ broken original progress";
const brokenImport = "{ broken imported progress";

async function corruptBothBanks(second: Page, originalKey: string, importedKey: string) {
  await second.evaluate(
    entries => {
      for (const [key, text] of entries) localStorage.setItem(key, text);
    },
    [
      [originalKey, brokenOriginal],
      [importedKey, brokenImport]
    ] as const
  );
}

export async function expectRecoveryIgnoresBankSwitch(
  page: Page,
  original: { id: string; progressKey: string },
  customBank: { id: string; questions: readonly { stem: string }[] }
) {
  const importedKey = `${KEYS.profilePrefix}${await deviceKey(page)}/${encodeStorageId(customBank.id)}`;
  const second = await page.context().newPage();
  const delayed = await holdProgressGet(page, original.id);
  try {
    await second.goto("/");
    await expect(second.getByRole("banner").getByRole("button", { name: "Copy resume link" })).toBeVisible();
    await corruptBothBanks(second, original.progressKey, importedKey);
    const recover = page.getByRole("button", { name: "Use synced copy" });
    await recover.click();
    await delayed.held;
    await expect(page.getByRole("alert")).toContainText("Checking synced progress");

    await second.getByRole("navigation", { name: "Study mode" }).getByRole("button", { name: "Settings" }).click();
    await chooseFile(second, second.getByRole("button", { name: "Import JSON bank" }), {
      name: "tabs-bank.json",
      json: customBank
    });
    const question = requireValue(customBank.questions[0], "imported question");
    await expect(page.getByRole("heading", { name: question.stem })).toBeVisible();
    await expect(recover).toBeDisabled();
    delayed.release();

    await expect(recover).toBeEnabled();
    await expect(page.getByRole("alert")).not.toContainText("Checking synced progress");
    const storage = await localStorageSnapshot(page);
    expect(storage[original.progressKey]).toBe(brokenOriginal);
    expect(storage[importedKey]).toBe(brokenImport);
  } finally {
    delayed.release();
    await second.close();
  }
}

export const localStorageSnapshot = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      Object.keys(localStorage)
        .sort()
        .map(key => [key, localStorage.getItem(key)])
    )
  );

export async function holdSaveLock(second: Page, lockName: string) {
  await second.evaluate(name => {
    const win = window as Window & { releaseLock?: () => void; lockHeld?: boolean };
    void navigator.locks.request(
      name,
      () =>
        new Promise<void>(resolve => {
          win.lockHeld = true;
          win.releaseLock = resolve;
        })
    );
  }, lockName);
  await expect
    .poll(() => second.evaluate(() => (window as Window & { lockHeld?: boolean }).lockHeld === true))
    .toBe(true);
}

export async function releaseSaveLock(second: Page) {
  if (second.isClosed()) return;
  await second.evaluate(() => {
    (window as Window & { releaseLock?: () => void }).releaseLock?.();
  });
}

export async function chooseFile(page: Page, trigger: Locator, file: Download | { name: string; json: unknown }) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), trigger.click()]);
  if ("json" in file) {
    await chooser.setFiles({
      name: file.name,
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(file.json))
    });
  } else {
    await chooser.setFiles(await file.path());
  }
}
