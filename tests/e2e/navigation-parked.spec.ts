import {
  KEYS,
  answer,
  currentCard,
  expect,
  expectChoiceRowGeometry,
  expectFilterSelection,
  expectNoHorizontalOverflow,
  isProgressCall,
  modeButton,
  openApp,
  reloadApp,
  requireValue,
  setFilter,
  studyData,
  switchMode,
  test,
  toggleFilter,
  type Mode,
  type Page
} from "./fixtures.ts";

const views: Record<Mode, string> = {
  practice: "#question-view",
  exam: "#exam-view",
  parked: "#parked-view",
  history: "#history-view",
  settings: "#settings-view"
};

async function expectModesSwitchCleanly(page: Page, total: number, title: string) {
  for (const mode of ["exam", "parked", "history", "settings", "practice"] as const) {
    await switchMode(page, mode);
    for (const [other, selector] of Object.entries(views)) {
      await expect(modeButton(page, other as Mode)).toHaveAttribute("aria-pressed", String(other === mode));
      await expect(page.locator(selector)).toBeVisible({ visible: other === mode });
    }
    await expect(page.locator("#filter-panel")).toBeVisible({ visible: mode === "practice" || mode === "history" });
    await expect(page.locator("#daily-plan")).toBeVisible({ visible: mode === "practice" });
    if (mode === "parked") {
      await expect(page.locator("#parked-summary")).toHaveText("Park a question in Study to find it here.");
      await expect(page.locator("#parked-title")).toBeFocused();
    } else if (mode === "settings") {
      await expect(page.locator("#settings-title")).toBeFocused();
      await expect(page.locator("#bank-status")).toHaveText(`${title} · ${String(total)} questions · default bank.`);
      await expect(page.getByRole("button", { name: "Restore default bank" })).toBeDisabled();
    }
  }
}

async function expectFiltersNarrowAndPersist(page: Page) {
  await setFilter(page, "lecture", "2");
  await expect(page.locator("#filter-summary")).toHaveText("Filters (1 active)");
  expect((await currentCard(page)).question.lecture).toBe(2);

  await setFilter(page, "origin", "original");
  await expect(page.locator("#filter-summary")).toHaveText("Filters (2 active)");
  expect((await currentCard(page)).question).toMatchObject({ lecture: 2, kind: "original" });

  await setFilter(page, "lecture", "all");
  await setFilter(page, "origin", "all");
  await setFilter(page, "paper", "S24");
  expect((await currentCard(page)).question.paper).toBe("S24");

  await setFilter(page, "origin", "generated");
  await expect(page.locator("#empty-title")).toHaveText("No questions match");
  await expect(page.locator("#empty-message")).toHaveText("Choose another lecture, origin or exam paper.");

  await toggleFilter(page, "origin", "original");
  expect((await currentCard(page)).question).toMatchObject({ kind: "original", paper: "S24" });

  await switchMode(page, "history");
  await reloadApp(page);
  await expect(modeButton(page, "history")).toHaveAttribute("aria-pressed", "true");
  await expectFilterSelection(page, "origin", ["original", "generated"]);
  await expectFilterSelection(page, "paper", ["S24"]);
}

test("modes switch views, filters narrow the queue, and collapsed sidebar persists", async ({ page }) => {
  const { bank, course } = await studyData();
  await openApp(page);
  await expectModesSwitchCleanly(page, bank.questions.length, course.title);
  await expectFiltersNarrowAndPersist(page);

  const toggle = page.locator("#sidebar-toggle");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAttribute("aria-label", "Collapse sidebar");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAttribute("aria-label", "Expand sidebar");
  await expect(page.locator("#study-layout")).toHaveAttribute("data-sidebar-collapsed", "");
  await expect(page.locator("#sidebar-controls")).toBeHidden();
  expect(await page.evaluate(key => localStorage.getItem(key), KEYS.sidebar)).toBe("true");

  await reloadApp(page);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.locator("#study-layout")).toHaveAttribute("data-sidebar-collapsed", "");
  await toggle.click();
  await expect(page.locator("#sidebar-controls")).toBeVisible();
  expect(await page.evaluate(key => localStorage.getItem(key), KEYS.sidebar)).toBe("false");
});

test("a failed question bank request shows the load error without calling the progress API", async ({ page }) => {
  const progressCalls: string[] = [];
  page.on("request", request => {
    if (isProgressCall(request.url())) progressCalls.push(request.method());
  });
  await page.route("**/questions.json", route => route.abort());
  await page.goto("/");

  await expect(page.locator("#empty-view")).toBeVisible();
  await expect(page.locator("#empty-title")).toHaveText("Question bank could not load");
  await expect(page.locator("#empty-message")).toHaveText("Check your connection and reload to continue studying.");
  await expect(page.locator("#question-view")).toBeHidden();
  await expect(page.locator("#copy-resume")).toBeHidden();
  expect(progressCalls).toEqual([]);
});

async function expectParkedListSearchAndSort(page: Page, firstStem: string, secondStem: string) {
  await switchMode(page, "parked");
  const stems = page.locator("#parked-list .history-stem");
  await expect(page.locator("#parked-summary")).toHaveText("2 parked questions");
  await expect(stems).toHaveText([secondStem, firstStem]);
  await page.getByLabel("Sort parked questions").selectOption("oldest");
  await expect(stems).toHaveText([firstStem, secondStem]);

  const search = page.getByLabel("Search parked questions");
  await search.fill(firstStem);
  await expect(stems).toHaveText([firstStem]);
  await search.fill("zzzz no such parked card");
  await expect(page.locator("#parked-summary")).toHaveText("No matches among 2 parked questions.");
  await search.fill("");
}

test("parked cards can be listed, searched, sorted, opened and unparked", async ({ page }) => {
  const total = (await studyData()).defaultQuestionCount;
  await openApp(page);
  const parkButton = page.locator("#park-question");
  const count = page.locator("#parked-count");
  await expect(count).toBeHidden();

  const first = await currentCard(page);
  await parkButton.click();
  await expect(page.locator("#announcement")).toHaveText("Question parked.");
  await expect(count).toHaveText("1");
  const second = await currentCard(page);
  await parkButton.click();
  await expect(count).toHaveText("2");
  await expect(page.locator("#questions-done")).toHaveText(`2/${String(total)}`);

  await expectParkedListSearchAndSort(page, first.stem, second.stem);

  await page.locator(`[data-parked-question="${first.id}"]`).click();
  await expect(parkButton).toHaveText("Unpark question");
  await parkButton.click();
  await expect(page.locator("#announcement")).toHaveText("Question unparked.");
  await expect(page.locator(`[data-parked-question="${second.id}"]`)).toBeFocused();

  await page.locator(`[data-parked-question="${second.id}"]`).click();
  await page.getByRole("button", { name: "Back to Parked" }).click();
  await expect(page.locator(`[data-parked-question="${second.id}"]`)).toBeFocused();
  await switchMode(page, "practice");
  await expect(page.locator("#questions-done")).toHaveText(`1/${String(total)}`);
});

async function swipeLeftOnFeedback(page: Page) {
  const feedback = page.locator("#feedback");
  await feedback.scrollIntoViewIfNeeded();
  const box = requireValue(await feedback.boundingBox(), "feedback bounding box");
  const y = Math.round(box.y + Math.min(box.height / 2, 36));
  const startX = Math.round(box.x + box.width - 24);
  const endX = Math.round(startX - 120);
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: startX, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: endX, y }] });
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

test("mobile layout collapses filters, hides auto slide preview, supports touch swipe and avoids overflow @mobile", async ({
  page
}) => {
  await openApp(page);
  await expect(page.locator("#filter-panel")).toHaveJSProperty("open", false);
  await expect(page.locator("#filter-summary")).toBeVisible();
  await expect(page.locator("#lecture-filter")).toBeHidden();
  await expect(page.locator("#sidebar-toggle")).toBeHidden();
  await expectNoHorizontalOverflow(page);
  await expectChoiceRowGeometry(page, { vertical: 6.88, horizontal: 9.28 });

  await setFilter(page, "origin", "generated");
  await expect(page.locator("#filter-panel")).toHaveJSProperty("open", true);
  const first = await answer(page, "correct");
  await expect(page.locator("#slide-preview")).toBeHidden();
  await expectNoHorizontalOverflow(page);

  await swipeLeftOnFeedback(page);
  await expect(page.locator("#feedback")).toBeHidden();
  expect((await currentCard(page)).id).not.toBe(first.id);

  await switchMode(page, "settings");
  await page.getByLabel("Source preview after answering").selectOption("true");
  await switchMode(page, "practice");
  await answer(page, "correct");
  await expect(page.locator("#slide-preview")).toBeVisible();
  await expectNoHorizontalOverflow(page);
});
