import { expect, test as base } from "@playwright/test";
import { handleJourneyRoute, isAnalyticsUrl, setupUrl } from "./journey-fixture.mjs";

// These tests exercise the shipped UI and request construction with synthetic
// responses. Calculator checks separately exercise the pinned real US engine.
// Never forward a browser-test household or income-grid request to production.
const test = base.extend({
  calculations: [async ({ context }, use) => {
    const log = { requests: [], blockedPosts: [] };
    await context.route("**/*", route => handleJourneyRoute(route, log));
    await use(log);
    expect(log.blockedPosts).toEqual([]);
  }, { auto: true }],
});

async function openSetup(page, baseURL, country) {
  await page.goto(setupUrl(baseURL, country));
  await expect(
    page.getByRole("heading", { name: "What would you like to compare?" }),
  ).toBeFocused();
}

const next = (page) =>
  page.getByRole("button", { name: "Continue", exact: true }).click();
const heading = (page, name) =>
  page.getByRole("heading", { name, exact: true });
const scalarRequests = (requests) =>
  requests.filter((request) => !request.household.axes);

async function screenshot(page, testInfo, name) {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
    .toBe(true);
  const path = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path, fullPage: true });
  await testInfo.attach(name, { path, contentType: "image/png" });
}

async function resultsReady(page) {
  const results = page.getByRole("region", {
    name: "Comparison results",
    exact: true,
  });
  await expect(
    page.getByRole("region", { name: "Your household", exact: true }),
  ).toBeVisible();
  await expect(results.locator(".results")).toBeVisible();
  await expect(page.getByTestId("pe-wizard-review-household")).toHaveAttribute(
    "aria-describedby",
    /.+/,
  );
  await expect(results.getByRole("alert")).toHaveCount(0);
  return results;
}

async function edit(page, name) {
  await page.getByRole("button", { name: `Edit ${name}`, exact: true }).click();
  return page.getByRole("dialog", { name: "Edit your household" });
}

async function checkToggle(page, name) {
  const checkbox = page.getByLabel(name, { exact: true });
  // The native checkbox is visually hidden inside the clickable label.
  await page.locator("label.sf-toggle").filter({ has: checkbox }).click();
  await expect(checkbox).toBeChecked();
}

async function choose(page, label, option) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("keeps analytics off the network during setup", async ({ page, baseURL }) => {
  const analytics = [];
  page.on("request", request => {
    if (isAnalyticsUrl(new URL(request.url()))) analytics.push(request);
  });
  await openSetup(page, baseURL, "us");
  await next(page);
  // Playwright emits a request event even for the aborted script. No
  // collector should be contacted or even attempted by the page.
  for (const request of analytics) {
    expect(new URL(request.url()).hostname).toBe("www.googletagmanager.com");
    expect(await request.response(), request.url()).toBeNull();
  }
});

test("aborts a POST to an unmatched calculation path", async ({
  page,
  baseURL,
  calculations,
}) => {
  await openSetup(page, baseURL, "uk");
  const url = new URL("/uk/calculate/", page.url()).href;
  await expect(
    page.evaluate(target => fetch(target, { method: "POST" }), url),
  ).rejects.toThrow();
  // Consume only the intentional failure. Teardown checks for any others.
  expect(calculations.blockedPosts.shift()).toBe(url);
  expect(calculations.requests).toHaveLength(0);
});

test("initial setup retains answers on Back and focuses repeated validation errors", async ({
  page,
  baseURL,
  calculations,
}, testInfo) => {
  const { requests } = calculations;
  await openSetup(page, baseURL, "us");
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await expect(
    page.getByRole("textbox", { name: "You income", exact: true }),
  ).toHaveCount(0);
  await screenshot(page, testInfo, "initial-comparison");
  await next(page);
  await expect(heading(page, "Who is in your household?")).toBeFocused();
  await page.getByLabel("You income", { exact: true }).fill("21000");
  await page.getByLabel("You age", { exact: true }).fill("37");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(heading(page, "What would you like to compare?")).toBeFocused();
  await next(page);
  await expect(page.getByLabel("You income", { exact: true })).toHaveValue(
    "21,000",
  );
  await expect(page.getByLabel("You age", { exact: true })).toHaveValue("37");
  const formAlert = page
    .getByRole("region", { name: "Set up your comparison", exact: true })
    .getByRole("alert");
  await page.getByLabel("You age", { exact: true }).fill("");
  await next(page);
  await expect(formAlert).toContainText("Check the ages below");
  await expect(formAlert).toBeFocused();
  await expect(page.getByLabel("You age", { exact: true })).toHaveValue("");
  await next(page);
  await expect(formAlert).toBeFocused();
  await screenshot(page, testInfo, "household-validation");
  expect(requests).toHaveLength(0);
});

test("US childcare journey preserves model inputs and edit Cancel and Save focus", async ({
  page,
  baseURL,
  calculations,
}, testInfo) => {
  const { requests } = calculations;
  await openSetup(page, baseURL, "us");
  await next(page);
  await page.getByLabel("You income", { exact: true }).fill("21000");
  await page.getByRole("button", { name: "Add child", exact: true }).click();
  await page.getByLabel("Child 1 age", { exact: true }).fill("0");
  await expect(page.getByText("Step 2 of 5")).toBeVisible();
  await screenshot(page, testInfo, "us-household");
  await next(page);
  await checkToggle(page, "You meets SSI disability criteria");
  await next(page);
  await expect(heading(page, "How many hours do you work?")).toBeFocused();
  await page.getByLabel("Your work hours / week", { exact: true }).fill("0");
  await next(page);
  await expect(heading(page, "Do you pay for childcare?")).toBeFocused();
  await expect(
    page.getByLabel("Child 1 annual childcare price ($)", { exact: true }),
  ).toHaveValue("0");
  await checkToggle(page, "Child 1 enrolled in Head Start or Early Head Start");
  await screenshot(page, testInfo, "us-childcare");
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Calculate", exact: true }).click();
  await resultsReady(page);
  const married = scalarRequests(requests).find(
    (request) => Object.keys(request.household.tax_units).length === 1,
  );
  expect(married.household.people.you.age).toEqual({ 2026: 40 });
  expect(married.household.people.you.employment_income).toEqual({
    2026: 21000,
  });
  expect(married.household.people.child_1.age).toEqual({ 2026: 0 });
  expect(married.household.people.you.meets_ssi_disability_criteria).toEqual({
    2026: true,
  });
  expect(married.household.people.you.weekly_hours_worked_before_lsr).toEqual({
    2026: 0,
  });
  expect(married.household.people.child_1.is_enrolled_in_head_start).toEqual({ 2026: true });
  await screenshot(page, testInfo, "us-results-synthetic");
  const beforeEdit = scalarRequests(requests).length;
  const cancelHash = new URL(page.url()).hash;
  const cancelDialog = await edit(page, "household");
  await expect(
    cancelDialog.getByRole("heading", { name: "Who is in your household?" }),
  ).toBeFocused();
  await cancelDialog.getByLabel("You income", { exact: true }).fill("33000");
  await cancelDialog
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Edit household", exact: true }),
  ).toBeFocused();
  expect(new URL(page.url()).hash).toBe(cancelHash);
  expect(scalarRequests(requests)).toHaveLength(beforeEdit);
  const saveDialog = await edit(page, "household");
  await expect(
    saveDialog.getByLabel("You income", { exact: true }),
  ).toHaveValue("21,000");
  await saveDialog.getByLabel("Child 1 age", { exact: true }).fill("1");
  await saveDialog
    .getByRole("button", { name: "Continue", exact: true })
    .click();
  await expect(
    saveDialog.getByRole("heading", { name: "Do you pay for childcare?" }),
  ).toBeFocused();
  await expect(
    saveDialog.getByLabel(
      "Child 1 enrolled in Head Start or Early Head Start",
      { exact: true },
    ),
  ).toBeChecked();
  await screenshot(page, testInfo, "us-edit-childcare-followup");
  await saveDialog
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  const results = await resultsReady(page);
  await expect(results).toBeFocused();
  await expect.poll(() => scalarRequests(requests).length).toBe(beforeEdit + 2);
  const updated = scalarRequests(requests)
    .slice(-2)
    .find((request) => Object.keys(request.household.tax_units).length === 1);
  expect(updated.household.people.child_1.age).toEqual({ 2026: 1 });
  expect(updated.household.people.you.weekly_hours_worked_before_lsr).toEqual({
    2026: 0,
  });
  expect(updated.household.people.you.meets_ssi_disability_criteria).toEqual({
    2026: true,
  });
});

test("UK journey retains distinct childcare housing and finance fields through edits", async ({
  page,
  baseURL,
  calculations,
}, testInfo) => {
  const { requests } = calculations;
  await openSetup(page, baseURL, "uk");
  await expect(
    page.getByRole("combobox", { name: "Year", exact: true }),
  ).toHaveText("2026-27");
  await expect(
    page.getByRole("radio", { name: /^Living together/ }),
  ).toHaveCount(0);
  await screenshot(page, testInfo, "uk-comparison");
  await next(page);
  await expect(page.getByLabel("You age", { exact: true })).toHaveValue("35");
  await page.getByRole("button", { name: "Add child", exact: true }).click();
  await page.getByLabel("Child 1 age", { exact: true }).fill("3");
  await next(page);
  await checkToggle(page, "You carer");
  await next(page);
  await expect(heading(page, "Do you pay for childcare?")).toBeFocused();
  await expect(
    page.getByLabel("Your work hours / week", { exact: true }),
  ).toHaveCount(0);
  await page.getByLabel("Annual childcare costs", { exact: true }).fill("1200");
  await next(page);
  await expect(heading(page, "What are your housing costs?")).toBeFocused();
  await expect(page.getByLabel("Annual rent", { exact: true })).toBeDisabled();
  await choose(page, "Tenure", "Rented privately");
  await page.getByLabel("Annual rent", { exact: true }).fill("12000");
  await expect(
    page.getByRole("combobox", { name: "Rental market area", exact: true }),
  ).toBeVisible();
  await screenshot(page, testInfo, "uk-housing");
  await next(page);
  await page.getByLabel("Savings", { exact: true }).fill("5000");
  await page
    .getByLabel("You self-employment income", { exact: true })
    .fill("2000");
  await page
    .getByLabel("Your partner private pension income", { exact: true })
    .fill("3000");
  await screenshot(page, testInfo, "uk-finances");
  expect(requests).toHaveLength(0);
  await page.getByRole("button", { name: "Calculate", exact: true }).click();
  await resultsReady(page);
  expect(scalarRequests(requests)).toHaveLength(3);
  expect(
    scalarRequests(requests).every((request) => request.country === "uk"),
  ).toBe(true);
  const coupled = scalarRequests(requests).find((request) =>
    Object.keys(request.household.people).includes("your partner"),
  );
  expect(coupled.household.households["your household"].rent).toEqual({
    2026: 12000,
  });
  await page.getByText("Other household details", { exact: true }).click();
  const dialog = await edit(page, "housing");
  await expect(
    dialog.getByRole("heading", { name: "What are your housing costs?" }),
  ).toBeFocused();
  await expect(dialog.getByLabel("Annual rent", { exact: true })).toHaveValue(
    "12,000",
  );
  await dialog.getByLabel("Annual rent", { exact: true }).fill("15000");
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Edit housing", exact: true }),
  ).toBeFocused();
  const reopened = await edit(page, "housing");
  await expect(reopened.getByLabel("Annual rent", { exact: true })).toHaveValue(
    "12,000",
  );
  await reopened.getByLabel("Annual rent", { exact: true }).fill("15000");
  await reopened
    .getByRole("button", { name: "Save changes", exact: true })
    .click();
  const results = await resultsReady(page);
  await expect(results).toBeFocused();
  await expect.poll(() => scalarRequests(requests).length).toBe(6);
  const editedCouple = scalarRequests(requests)
    .slice(-3)
    .find((request) =>
      Object.keys(request.household.people).includes("your partner"),
    );
  expect(editedCouple.household.households["your household"].rent).toEqual({
    2026: 15000,
  });
  for (const { household } of [coupled, editedCouple]) {
    expect(household.people.you.is_carer_for_benefits).toEqual({ 2026: true });
    expect(household.people.child_1.childcare_expenses).toEqual({ 2026: 1200 });
    expect(household.households["your household"].savings).toEqual({ 2026: 5000 });
    expect(household.people.you.self_employment_income).toEqual({ 2026: 2000 });
    expect(household.people["your partner"].private_pension_income).toEqual({ 2026: 3000 });
  }
  await screenshot(page, testInfo, "uk-results-synthetic");
});
