import {
  chooseFile,
  deviceKey,
  downloadJSON,
  expect,
  expectNoHorizontalOverflow,
  modeButton,
  openApp,
  openDevices,
  openInNewBrowser,
  reloadApp,
  savedProgress,
  serverProgress,
  switchMode,
  test,
  type Page
} from "./fixtures.ts";

async function selectExamPreset(page: Page, minutes: number) {
  const button = page.locator(`.exam-preset[data-exam-minutes="${String(minutes)}"]`);
  await button.click();
  await expect(button).toHaveAttribute("aria-pressed", "true");
}

async function toggleExamFilter(page: Page, kind: "lecture" | "origin" | "paper", value: string) {
  const group = page.locator(`#exam-${kind}-filter`);
  if (!(await group.evaluate(el => (el as HTMLDetailsElement).open))) {
    await group.locator("summary").click();
  }
  await group.locator(`input[value="${value}"]`).click();
  await group.locator("summary").click();
}

async function verifySetupScalingAndFilters(page: Page) {
  await expect(page.locator('.exam-preset[data-exam-minutes="60"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#exam-pool-status")).toContainText("35 will be sampled");
  await expect(page.locator("#exam-include-latest")).not.toBeChecked();

  await toggleExamFilter(page, "origin", "recording");
  await expect(page.locator("#exam-start")).toBeDisabled();
  await expect(page.locator("#exam-pool-status")).toHaveAttribute("data-blocked", "true");

  await selectExamPreset(page, 15);
  await expect(page.locator("#exam-pool-status")).toContainText("12 eligible questions · 9 will be sampled");
  await expect(page.locator("#exam-start")).toBeEnabled();

  await toggleExamFilter(page, "origin", "recording");
  await selectExamPreset(page, 60);
  await toggleExamFilter(page, "paper", "W25");
  await expect(page.locator("#exam-pool-status")).toContainText("35 eligible questions · 35 will be sampled");
  await toggleExamFilter(page, "paper", "W25");
}

async function verifyPauseLeaveAndOvertime(page: Page) {
  const firstStem = await page.locator("#exam-question-title").textContent();
  await page.locator("#exam-choices button.choice-row").first().click();
  await expect(page.locator("#exam-progress-counter")).toContainText("1/9 answered");
  await page.locator("#exam-flag").click();
  await expect(page.locator("#exam-flag")).toHaveAttribute("aria-pressed", "true");

  await page.locator("#exam-pause").click();
  await expect(page.locator("#exam-paused-panel")).toBeVisible();
  await expect(page.locator("#exam-question-title")).toBeHidden();
  await page.locator("#exam-resume").click();
  await expect(page.locator("#exam-question-title")).toHaveText(firstStem ?? "");

  await modeButton(page, "practice").click();
  await expect(page.locator("#exam-leave-dialog")).toBeVisible();
  await page.locator("#exam-leave-dialog").getByRole("button", { name: "Stay in exam" }).click();
  await expect(page.locator("#exam-question-title")).toBeVisible();

  await modeButton(page, "practice").click();
  await page.locator("#exam-confirm-leave").click();
  await expect(page.locator("#question-view")).toBeVisible();
  await expect(page.locator("#exam-timer-badge")).toHaveText("Paused");

  await switchMode(page, "exam");
  await page.locator("#exam-resume").click();
  await expect(page.locator("#exam-paused-panel")).toBeHidden();
  await reloadApp(page);
  await expect(page.locator("#exam-progress-counter")).toContainText("1/9 answered");
}

async function submitAndVerifyReview(page: Page) {
  await page.locator("#exam-submit").click();
  await expect(page.locator("#exam-submit-dialog")).toBeVisible();
  await page.locator("#exam-confirm-submit").click();
  await expect(page.locator("#exam-review-score")).toContainText("/ 9");
  await expect(page.locator("#exam-review-list .exam-review-item")).toHaveCount(9);
  await page.locator('[data-exam-review-filter="wrong"]').click();
  expect(await page.locator("#exam-review-list .exam-review-item").count()).toBeGreaterThanOrEqual(8);
  expect((await savedProgress(page))?.records ?? {}).toEqual({});
}

test("exam mode enforces scaling, pause/leave/overtime, stays isolated from Study, and syncs across devices", async ({
  page,
  browser,
  request
}) => {
  await openApp(page);
  await switchMode(page, "exam");
  await verifySetupScalingAndFilters(page);

  await toggleExamFilter(page, "origin", "recording");
  await selectExamPreset(page, 15);
  await page.locator("#exam-start").click();
  await expect(page.locator("#exam-progress-counter")).toContainText("Question 1 of 9 · 0/9 answered");
  await expect(page.locator("#exam-timer")).toContainText("15:00");

  await verifyPauseLeaveAndOvertime(page);
  await page.clock.fastForward(16 * 60 * 1000);
  await expect(page.locator("#exam-timer")).toHaveAttribute("data-state", "overtime");
  await expect(page.locator("#exam-timer")).toContainText("+01:");
  await submitAndVerifyReview(page);

  const key = await deviceKey(page);
  await expect.poll(async () => (await serverProgress(request, key)).exams?.length ?? 0).toBe(1);

  const second = await openInNewBrowser(browser, `${new URL(page.url()).origin}/#pair=${key}`);
  try {
    await switchMode(second.page, "exam");
    await expect(second.page.locator("#exam-history-list .exam-history-button")).toHaveCount(1);
    await second.page.locator("#exam-history-list .exam-history-button").first().click();
    await expect(second.page.locator("#exam-review-score")).toContainText("/ 9");
  } finally {
    await second.context.close();
  }
});

test("exam history round-trips through progress backup export and import", async ({ page, browser }) => {
  await openApp(page);
  await switchMode(page, "exam");
  await toggleExamFilter(page, "origin", "recording");
  await selectExamPreset(page, 15);
  await page.locator("#exam-start").click();
  await page.locator("#exam-submit").click();
  await page.locator("#exam-confirm-submit").click();
  await expect(page.locator("#exam-review-score")).toContainText("/ 9");

  await openDevices(page);
  const exported = await downloadJSON(page, page.getByRole("button", { name: "Download progress" }));
  expect(Array.isArray(exported.json["exams"])).toBe(true);

  const fresh = await openInNewBrowser(browser, new URL(page.url()).origin);
  try {
    await openDevices(fresh.page);
    await chooseFile(fresh.page, fresh.page.getByRole("button", { name: "Import progress" }), {
      name: "study-progress.json",
      json: exported.json
    });
    await expect(fresh.page.locator("#progress-status")).toContainText("1 exam");
    await switchMode(fresh.page, "exam");
    await expect(fresh.page.locator("#exam-history-list .exam-history-button")).toHaveCount(1);
  } finally {
    await fresh.context.close();
  }
});

test("exam screen hides study card cleanly and avoids horizontal overflow on mobile @mobile", async ({ page }) => {
  await openApp(page);
  await switchMode(page, "exam");
  await expect(page.locator("#question-view")).toBeHidden();
  await expect(page.locator("#exam-view")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await toggleExamFilter(page, "origin", "recording");
  await selectExamPreset(page, 15);
  await page.locator("#exam-start").click();
  await expect(page.locator("#exam-question-title")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  await page.locator("#exam-pause").click();
  await expect(page.locator("#exam-paused-panel")).toBeVisible();
  await expectNoHorizontalOverflow(page);

  // Two-step discard confirmation prevents accidental exam loss.
  await page.locator("#exam-discard").click();
  await expect(page.locator("#exam-discard")).toHaveText("Confirm discard");
  await page.locator("#exam-discard").click();
  await expect(page.locator("#exam-start")).toBeVisible();
});

test("narrow 320px nav keeps Parked badge clear of Progress, and failed pause keeps user in Exam mode", async ({
  page
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await openApp(page);
  await page.evaluate(() => {
    const parked = document.querySelector("#parked-count");
    if (parked) {
      parked.textContent = "10";
      parked.removeAttribute("hidden");
    }
  });
  const parkedBox = await modeButton(page, "parked").boundingBox();
  const progressBox = await modeButton(page, "history").boundingBox();
  const badgeBox = await page.locator("#parked-count").boundingBox();
  expect(parkedBox && progressBox && badgeBox).toBeTruthy();
  expect((badgeBox?.x ?? 0) + (badgeBox?.width ?? 0)).toBeLessThanOrEqual((progressBox?.x ?? 0) + 0.5);
  await expectNoHorizontalOverflow(page);

  await switchMode(page, "exam");
  await toggleExamFilter(page, "origin", "recording");
  await selectExamPreset(page, 15);
  await page.locator("#exam-start").click();
  await expect(page.locator("#exam-question-title")).toBeVisible();

  await page.evaluate(() => {
    const save = Storage.prototype.setItem.bind(localStorage);
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.endsWith("/active-exam")) throw new DOMException("Quota exceeded", "QuotaExceededError");
      save(key, value);
    };
  });
  await modeButton(page, "practice").click();
  await page.locator("#exam-confirm-leave").click();
  await expect(page.locator("#exam-view")).toBeVisible();
  await expect(page.locator("#exam-alert")).toBeVisible();
  await expect(page.locator("#question-view")).toBeHidden();
});
