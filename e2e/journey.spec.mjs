import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";

const metadata = JSON.parse(
  readFileSync(new URL("../lib/metadata.json", import.meta.url), "utf8"),
);
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/accounting.json", import.meta.url), "utf8"),
);

// These tests exercise the shipped UI and request construction with synthetic
// responses. Calculator checks separately exercise the pinned real US engine.
// Never forward a browser-test household or income-grid request to production.
async function mockCalculations(page) {
  const requests = [];
  await page.route(/\/(us|uk)\/calculate(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const request = route.request().postDataJSON();
    const situation = request.household;
    requests.push({
      country: new URL(route.request().url()).pathname.split("/")[1],
      ...request,
    });
    const count = (situation.axes || []).reduce(
      (size, group) => size * group[0].count,
      1,
    );
    const series = {};
    for (const [plural, entities] of Object.entries(situation)) {
      if (plural === "axes") continue;
      for (const entity of Object.values(entities)) {
        for (const [variable, periods] of Object.entries(entity)) {
          if (
            !Array.isArray(periods) &&
            Object.values(periods || {}).includes(null)
          ) {
            series[variable] = Array(count).fill(0);
          }
        }
      }
    }
    for (const [variable, value] of Object.entries(fixture.series))
      series[variable] = Array(count).fill(value);
    await route.fulfill({
      json: {
        model_version: metadata.modelVersion,
        result: situation,
        accounting: { version: 1, axis_order: "first_axis_fastest", series },
      },
    });
  });
  return requests;
}

async function openSetup(page, baseURL, country) {
  const url = new URL(baseURL);
  url.hash = "";
  if (
    url.hostname === "policyengine.org" ||
    url.hostname === "www.policyengine.org"
  ) {
    url.pathname = `/${country}/marriage`;
  }
  url.searchParams.set("country", country);
  await page.goto(url.toString());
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

async function choose(page, label, option) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

test("initial setup retains answers on Back and focuses repeated validation errors", async ({
  page,
  baseURL,
}, testInfo) => {
  const requests = await mockCalculations(page);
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
  await page.getByLabel("You age", { exact: true }).fill("");
  await next(page);
  await expect(page.getByRole("alert")).toBeFocused();
  await expect(page.getByLabel("You age", { exact: true })).toHaveValue("");
  await next(page);
  await expect(page.getByRole("alert")).toBeFocused();
  await screenshot(page, testInfo, "household-validation");
  expect(requests).toHaveLength(0);
});

test("US childcare journey preserves model inputs and edit Cancel and Save focus", async ({
  page,
  baseURL,
}, testInfo) => {
  const requests = await mockCalculations(page);
  await openSetup(page, baseURL, "us");
  await next(page);
  await page.getByLabel("You income", { exact: true }).fill("21000");
  await page.getByRole("button", { name: "Add child", exact: true }).click();
  await page.getByLabel("Child 1 age", { exact: true }).fill("0");
  await expect(page.getByText("Step 2 of 5")).toBeVisible();
  await screenshot(page, testInfo, "us-household");
  await next(page);
  await page
    .getByLabel("You meets SSI disability criteria", { exact: true })
    .check();
  await next(page);
  await expect(heading(page, "How many hours do you work?")).toBeFocused();
  await page.getByLabel("Your work hours / week", { exact: true }).fill("0");
  await next(page);
  await expect(heading(page, "Do you pay for childcare?")).toBeFocused();
  await expect(
    page.getByLabel("Child 1 annual childcare price ($)", { exact: true }),
  ).toHaveValue("0");
  await page
    .getByLabel("Child 1 enrolled in Head Start or Early Head Start", {
      exact: true,
    })
    .check();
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
}, testInfo) => {
  const requests = await mockCalculations(page);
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
  await page.getByLabel("You carer", { exact: true }).check();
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
  expect(coupled.household.people.you.self_employment_income).toEqual({
    2026: 2000,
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
  expect(editedCouple.household.people.you.self_employment_income).toEqual({
    2026: 2000,
  });
  await screenshot(page, testInfo, "uk-results-synthetic");
});
