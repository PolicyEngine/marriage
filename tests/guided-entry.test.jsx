/** @vitest-environment jsdom */
import React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import MarriageApp, { encodeToHash } from "../app/MarriageApp.jsx";
import { getCategorizedPrograms, getHeatmapData } from "../lib/api.js";
import metadata from "../lib/childcare-metadata.json";

// Exercise the real shared form, dialog, and summary without network requests.
vi.mock("../lib/api.js", async (importOriginal) => ({
  ...await importOriginal(),
  getCategorizedPrograms: vi.fn(),
  getHeatmapData: vi.fn(),
}));
vi.mock("../app/components/ResultsDisplay.jsx", () => ({
  default: ({ results, headIncome, spouseIncome, onCellClick }) => (
    <section aria-label="Calculation results">
      <p>Calculated amount: {results.amount}</p>
      <p>Submitted earnings: {headIncome} and {spouseIncome}</p>
      <button onClick={() => onCellClick(30000, 25000)}>Explore earnings of 30000 and 25000</button>
    </section>
  ),
}));

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => { HTMLElement.prototype.scrollIntoView = vi.fn(); });
afterAll(() => { HTMLElement.prototype.scrollIntoView = originalScrollIntoView; });
beforeEach(() => {
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
  getCategorizedPrograms.mockResolvedValue({ amount: 35000 });
  getHeatmapData.mockResolvedValue(null);
});
afterEach(cleanup);

function next() {
  fireEvent.click(screen.getByRole("button", { name: "Continue", exact: true }));
}
function reachCalculation() {
  for (let step = 0; step < 10; step += 1) {
    if (screen.queryByRole("button", { name: "Calculate", exact: true })) return;
    next();
  }
  throw new Error("Setup never reached its final calculation step.");
}
function changeInput(name, value) {
  const field = screen.getByLabelText(name, { exact: true });
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
}
async function choose(label, option) {
  fireEvent.keyDown(screen.getByRole("combobox", { name: label }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: option }));
}
function progressStep(name) {
  return within(screen.getByRole("navigation", { name: "Setup progress" })).getByRole("button", { name });
}
function summary() {
  return screen.getByRole("region", { name: "Your household" });
}
async function edit(section = "household") {
  fireEvent.click(screen.getByRole("button", { name: `Edit ${section}`, exact: true }));
  return screen.findByRole("dialog", { name: "Edit your household" });
}
async function sharedResults(hash = "#country=us&region=CA&head=15000&spouse=10000&year=2026&living=cohabiting") {
  window.history.replaceState(null, "", hash);
  render(<MarriageApp initialCountry="us" />);
  await screen.findByRole("region", { name: "Calculation results" });
}

function reviewStep(heading) {
  const action = screen.getByRole("button", { name: /^(Continue|Save changes)$/ });
  const label = action.textContent;
  fireEvent.click(action);
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  expect(getHeatmapData).toHaveBeenCalledOnce();
  expect(label).toBe("Continue");
  expect(document.activeElement).toBe(screen.getByRole("heading", { name: heading }));
}

async function saveEdit() {
  fireEvent.click(screen.getByRole("button", { name: "Save changes", exact: true }));
  await waitFor(() => expect(getHeatmapData).toHaveBeenCalledTimes(2));
  expect(getCategorizedPrograms).toHaveBeenCalledTimes(2);
  const request = getCategorizedPrograms.mock.calls[1];
  expect(getHeatmapData.mock.calls[1][2]).toEqual(request[4]);
  expect(getHeatmapData.mock.calls[1][12]).toEqual(request[12]);
  return request;
}

async function californiaWithCare() {
  const care = encodeURIComponent(JSON.stringify([{ childcareCost: 4500 }]));
  const county = metadata.counties.CA[0];
  await sharedResults(`#country=us&region=CA&head=15000&spouse=10000&c=4:0&hwh=25&ccdf_slot=0&county=${county.value}&care=${care}`);
  const request = getCategorizedPrograms.mock.calls[0];
  expect(request[4]).toMatchObject([{ age: 4, childcareCost: 4500 }]);
  expect(request[12]).toMatchObject({ childcareWorkHours: { head: 25 }, childcareCounty: county.value, ccdfSlotAvailable: false });
  return county;
}

it("keeps an embedded page's answers in its own address and sends its host page nothing", async () => {
  const post = vi.fn();
  const embedded = [
    vi.spyOn(window, "self", "get").mockReturnValue({}),
    vi.spyOn(window, "parent", "get").mockReturnValue({ postMessage: post }),
  ];
  try {
    await sharedResults();
    expect(document.querySelector(".app.is-embedded")).toBeTruthy();
    expect(new URLSearchParams(window.location.hash.slice(1)).get("head")).toBe("15000");
    expect(post).not.toHaveBeenCalled();
  } finally {
    embedded.forEach((spy) => spy.mockRestore());
  }
});

it("keeps a new visit focused and sends no calculation while the user answers questions", () => {
  render(<MarriageApp initialCountry="us" />);
  expect(screen.getByRole("heading", { name: "What would you like to compare?" })).toBeTruthy();
  expect(screen.queryByRole("textbox", { name: "You income" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Use full form" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Calculate", exact: true })).toBeNull();
  next();
  expect(screen.getByRole("textbox", { name: "You income" }).value).toBe("45,000");
  expect(screen.getByRole("button", { name: "Add child" })).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Year" })).toBeNull();
  reachCalculation();
  expect(getCategorizedPrograms).not.toHaveBeenCalled();
  expect(getHeatmapData).not.toHaveBeenCalled();
});

it("retains answers through Back, then replaces setup with results and a household summary", async () => {
  render(<MarriageApp initialCountry="us" />);
  next();
  changeInput("You income", "21000");
  changeInput("Your partner income", "9000");
  changeInput("You age", "37");
  fireEvent.click(screen.getByRole("button", { name: "Add child" }));
  changeInput("Child 1 age", "3");
  fireEvent.click(screen.getByRole("button", { name: "Back", exact: true }));
  next();
  expect(screen.getByRole("textbox", { name: "You income" }).value).toBe("21,000");
  expect(screen.getByLabelText("Child 1 age").value).toBe("3");
  reachCalculation();
  fireEvent.click(screen.getByRole("button", { name: "Calculate", exact: true }));
  await screen.findByRole("region", { name: "Calculation results" });
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  const request = getCategorizedPrograms.mock.calls[0];
  expect(request.slice(0, 4)).toEqual(["us", "CA", 21000, 9000]);
  expect(request[4]).toEqual([expect.objectContaining({ age: 3, isDisabled: false })]);
  expect(request[8]).toBe(37);
  expect(request[12].livingArrangement).toBe("cohabiting");
  expect(screen.queryByRole("textbox", { name: "You income" })).toBeNull();
  expect(screen.queryByRole("navigation", { name: "Setup progress" })).toBeNull();
  expect(screen.queryByRole("complementary")).toBeNull();
  expect(summary().textContent).toContain("21,000");
  expect(new URLSearchParams(window.location.hash.slice(1)).get("head")).toBe("21000");
});

it("requires fresh health, housing and finance visits after switching from the UK to the US and back", async () => {
  render(<MarriageApp initialCountry="uk" />);
  next();
  changeInput("You income", "21000");
  next();
  fireEvent.click(screen.getByLabelText("You carer"));
  next();
  await choose("Tenure", "Rented privately");
  changeInput("Annual rent", "12000");
  next();
  changeInput("Savings", "5000");
  fireEvent.click(progressStep("Comparison"));
  await choose("Country", "United States");
  expect(progressStep("Health and care").disabled).toBe(true);
  await choose("Country", "United Kingdom");
  expect(progressStep("Household").disabled).toBe(false);
  expect(progressStep("Health and care").disabled).toBe(true);
  fireEvent.click(progressStep("Household"));
  expect(screen.getByLabelText("You income").value).toBe("21,000");
  next();
  expect(screen.getByLabelText("You carer").checked).toBe(false);
  expect(progressStep("Housing").disabled).toBe(true);
  next();
  expect(screen.getByRole("combobox", { name: "Tenure" }).textContent).toBe("Owned outright");
  expect(screen.getByLabelText("Annual rent").disabled).toBe(true);
  expect(progressStep("Other income and savings").disabled).toBe(true);
  next();
  expect(screen.getByLabelText("Savings").value).toBe("0");
  expect(getCategorizedPrograms).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
  await waitFor(() => expect(getHeatmapData).toHaveBeenCalledOnce());
  const request = getCategorizedPrograms.mock.calls[0];
  expect(request.slice(0, 3)).toEqual(["uk", "ENGLAND", 21000]);
  expect(request[12]).toMatchObject({ carerStatus: { head: false }, tenureType: "OWNED_OUTRIGHT", rent: 0, savings: 0 });
  expect(getHeatmapData.mock.calls[0][12]).toEqual(request[12]);
});

it("requires fresh work and childcare visits after switching from the US to the UK and back", async () => {
  render(<MarriageApp initialCountry="us" />);
  fireEvent.click(screen.getByRole("radio", { name: /^Living separately/ }));
  next();
  fireEvent.click(screen.getByRole("button", { name: "Add child" }));
  changeInput("Child 1 age", "4");
  next();
  fireEvent.click(screen.getByLabelText("You has ESI"));
  next();
  changeInput("Your work hours / week", "25");
  changeInput("Partner’s work hours / week", "0");
  next();
  changeInput("Child 1 annual childcare price ($)", "4500");
  changeInput("Child 1 care hours / day", "6");
  fireEvent.click(screen.getByLabelText("Assume a funded childcare slot"));
  fireEvent.click(progressStep("Comparison"));
  await choose("Country", "United Kingdom");
  expect(progressStep("Health and care").disabled).toBe(true);
  await choose("Country", "United States");
  expect(screen.getByRole("radio", { name: /^Living together/ }).checked).toBe(true);
  expect(progressStep("Household").disabled).toBe(false);
  expect(progressStep("Health and care").disabled).toBe(true);
  fireEvent.click(progressStep("Household"));
  expect(screen.getByLabelText("Child 1 age").value).toBe("4");
  next();
  expect(screen.getByLabelText("You has ESI").checked).toBe(false);
  expect(progressStep("Work").disabled).toBe(true);
  next();
  expect(screen.getByLabelText("Your work hours / week").value).toBe("40");
  expect(screen.getByLabelText("Partner’s work hours / week").value).toBe("40");
  expect(progressStep("Childcare").disabled).toBe(true);
  next();
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("0");
  expect(getCategorizedPrograms).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
  await waitFor(() => expect(getHeatmapData).toHaveBeenCalledOnce());
  const request = getCategorizedPrograms.mock.calls[0];
  expect(request.slice(0, 2)).toEqual(["us", "CA"]);
  expect(request[4]).toMatchObject([{ age: 4, childcareCost: 0, childcareHoursPerDay: 8 }]);
  expect(request[10].head).toBe(false);
  expect(request[12]).toMatchObject({ livingArrangement: "cohabiting", childcareWorkHours: { head: 40, spouse: 40 }, ccdfSlotAvailable: true });
  expect(getHeatmapData.mock.calls[0][2]).toEqual(request[4]);
  expect(getHeatmapData.mock.calls[0][12]).toEqual(request[12]);
});

it.each([
  ["#country=us&region=CA&head=15000&spouse=10000&c=3:0&year=2026&living=cohabiting", "us", "cohabiting"],
  ["#region=CA&head=15000&spouse=10000&c=3:0&year=2026", "us", "separate"],
  ["#country=uk&region=ENGLAND&head=15000&spouse=10000&year=2026", "uk", "separate"],
])("opens shared results without mounting setup or the editing form: %s", async (hash, countryId, livingArrangement) => {
  window.history.replaceState(null, "", hash);
  render(<React.StrictMode><MarriageApp initialCountry="us" /></React.StrictMode>);
  await screen.findByRole("region", { name: "Calculation results" });
  expect(screen.queryByRole("navigation", { name: "Setup progress" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "You income" })).toBeNull();
  expect(summary().textContent).toContain("15,000");
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  expect(getCategorizedPrograms.mock.calls[0][0]).toBe(countryId);
  expect(getCategorizedPrograms.mock.calls[0][12].livingArrangement).toBe(livingArrangement);
  await edit();
  expect(screen.getByRole("textbox", { name: "You income" }).value).toBe("15,000");
  expect(screen.getByRole("textbox", { name: "Your partner income" }).value).toBe("10,000");
});

it("renders shared review rows with native edit buttons inside list items", async () => {
  await sharedResults();
  const household = within(summary());
  const button = household.getByRole("button", { name: "Edit household", exact: true });
  expect(button.tagName).toBe("BUTTON");
  expect(button.getAttribute("role")).toBeNull();
  expect(button.parentElement.getAttribute("role")).toBe("listitem");
  expect(button.textContent).toContain("15,000");
  expect(button.textContent).toContain("Edit");
  expect(document.getElementById(button.getAttribute("aria-describedby")).textContent).toContain("15,000");
});

it.each([
  ["us", "CA", ["Work"]],
  ["uk", "ENGLAND", ["Housing", "Other income and savings"]],
])("names every %s review button after its visible section label", async (country, region, details) => {
  await sharedResults(`#country=${country}&region=${region}&head=15000&spouse=10000&c=3:0&year=2026`);
  const household = within(summary());
  fireEvent.click(household.getByText("Other household details"));
  const labels = ["Comparison", "Household", "Health and care", "Childcare", ...details];
  expect(household.getAllByRole("button")).toHaveLength(labels.length);
  for (const label of labels) {
    const button = household.getByRole("button", { name: `Edit ${label.toLowerCase()}` });
    expect(within(button).getByText(label)).toBeTruthy();
  }
});

it("uses a country-only UK link for setup with fiscal-year labels", () => {
  window.history.replaceState(null, "", "#country=uk");
  render(<MarriageApp initialCountry="us" />);
  expect(screen.getByRole("heading", { name: "What would you like to compare?" })).toBeTruthy();
  expect(screen.getByRole("combobox", { name: "Year" }).textContent).toBe("2026-27");
  expect(screen.queryByRole("radio", { name: /^Living together/ })).toBeNull();
  next();
  expect(screen.getByRole("spinbutton", { name: "You age" }).value).toBe("35");
  expect(getCategorizedPrograms).not.toHaveBeenCalled();
});

it.each([
  "#country=us&head=15000",
  "#country=us&region=CA&head=15000&care=not-json",
])("falls back to setup for an incomplete or malformed hash: %s", (hash) => {
  window.history.replaceState(null, "", hash);
  render(<MarriageApp initialCountry="us" />);
  expect(screen.getByRole("heading", { name: "What would you like to compare?" })).toBeTruthy();
  expect(getCategorizedPrograms).not.toHaveBeenCalled();
  expect(getHeatmapData).not.toHaveBeenCalled();
});

it.each(["Cancel", "Escape"])("discards an earnings draft on %s and retains the committed results, summary, and URL", async (dismissal) => {
  await sharedResults();
  const hash = window.location.hash;
  const committedSummary = summary().textContent;
  const dialog = await edit();
  changeInput("You income", "99000");
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  if (dismissal === "Cancel") fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", exact: true }));
  else fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit household", exact: true })));
  expect(screen.getByText("Submitted earnings: 15000 and 10000")).toBeTruthy();
  expect(summary().textContent).toBe(committedSummary);
  expect(window.location.hash).toBe(hash);
  await edit();
  expect(screen.getByRole("textbox", { name: "You income" }).value).toBe("15,000");
});

it("discards a country change when the comparison editor is canceled", async () => {
  await sharedResults();
  const hash = window.location.hash;
  const committedSummary = summary().textContent;
  const dialog = await edit("comparison");
  fireEvent.keyDown(within(dialog).getByRole("combobox", { name: "Country" }), { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: "United Kingdom" }));
  expect(screen.getByRole("combobox", { name: "Year" }).textContent).toBe("2026-27");
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel", exact: true }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  expect(window.location.hash).toBe(hash);
  expect(summary().textContent).toBe(committedSummary);
  expect(screen.getByText("Submitted earnings: 15000 and 10000")).toBeTruthy();
  await edit("comparison");
  expect(screen.getByRole("combobox", { name: "Year" }).textContent).toBe("2026");
  expect(screen.getByRole("radio", { name: /^Living together/ })).toBeTruthy();
});

it.each([
  ["accepting the defaults", "OWNED_OUTRIGHT", 0, 0],
  ["entering rent and savings again", "RENT_PRIVATELY", 12000, 5000],
])("reviews cleared UK answers after switching countries and back before %s", async (_, tenureType, rent, savings) => {
  await sharedResults("#country=uk&region=ENGLAND&head=15000&spouse=10000&hc=1&tenure=RENT_PRIVATELY&rent=12000&sav=5000");
  expect(getCategorizedPrograms.mock.calls[0][12]).toMatchObject({ tenureType: "RENT_PRIVATELY", rent: 12000, savings: 5000 });
  await edit("comparison");
  await choose("Country", "United States");
  await choose("Country", "United Kingdom");
  reviewStep("Do any of these apply?");
  expect(screen.getByLabelText("You carer").checked).toBe(false);
  reviewStep("What are your housing costs?");
  expect(screen.getByRole("combobox", { name: "Tenure" }).textContent).toBe("Owned outright");
  expect(screen.getByLabelText("Annual rent").disabled).toBe(true);
  if (rent) {
    await choose("Tenure", "Rented privately");
    changeInput("Annual rent", "12000");
  }
  reviewStep("Do you have other income or savings?");
  expect(screen.getByLabelText("Savings").value).toBe("0");
  if (savings) changeInput("Savings", "5000");
  const request = await saveEdit();
  expect(request.slice(0, 2)).toEqual(["uk", "ENGLAND"]);
  expect(request[12]).toMatchObject({ carerStatus: { head: false }, tenureType, rent, savings });
});

it.each([
  ["accepting the defaults", 40, 0],
  ["entering hours and care again", 25, 4500],
])("reviews cleared US answers after switching countries and back before %s", async (_, hours, cost) => {
  await californiaWithCare();
  await edit("comparison");
  await choose("Country", "United Kingdom");
  await choose("Country", "United States");
  reviewStep("Do any of these apply?");
  reviewStep("How many hours do you work?");
  expect(screen.getByLabelText("Your work hours / week").value).toBe("40");
  if (cost) changeInput("Your work hours / week", "25");
  reviewStep("Do you pay for childcare?");
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("0");
  if (cost) {
    changeInput("Child 1 annual childcare price ($)", "4500");
    fireEvent.click(screen.getByLabelText("Assume a funded childcare slot"));
  }
  const request = await saveEdit();
  expect(request.slice(0, 2)).toEqual(["us", "CA"]);
  expect(request[4]).toMatchObject([{ age: 4, childcareCost: cost }]);
  expect(request[12]).toMatchObject({ childcareWorkHours: { head: hours }, ccdfSlotAvailable: !cost });
});

it.each([
  ["us", "CA", "United Kingdom", "uk", "ENGLAND"],
  ["uk", "ENGLAND", "United States", "us", "CA"],
])("saves a country change from %s without silently changing either adult's age or earnings", async (oldCountry, oldRegion, choice, newCountry, newRegion) => {
  await sharedResults(`#country=${oldCountry}&region=${oldRegion}&head=15000&spouse=10000&ha=63&sa=61&year=2026`);
  await edit("comparison");
  await choose("Country", choice);
  reviewStep("Do any of these apply?");
  if (newCountry === "uk") {
    reviewStep("What are your housing costs?");
    reviewStep("Do you have other income or savings?");
  } else {
    reviewStep("How many hours do you work?");
  }
  const request = await saveEdit();
  expect(request.slice(0, 4)).toEqual([newCountry, newRegion, 15000, 10000]);
  expect(request.slice(8, 10)).toEqual([63, 61]);
  const hash = new URLSearchParams(window.location.hash.slice(1));
  expect(hash.get("country")).toBe(newCountry);
  expect(hash.get("ha")).toBe("63");
  expect(hash.get("sa")).toBe("61");
  await edit();
  expect(screen.getByLabelText("You age").value).toBe("63");
  expect(screen.getByLabelText("Your partner age").value).toBe("61");
});

it("asks for the cleared county after switching states and back without a funded slot", async () => {
  const county = await californiaWithCare();
  await edit("comparison");
  await choose("State", "Colorado");
  await choose("State", "California");
  reviewStep("Do you pay for childcare?");
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("4500");
  expect(screen.getByLabelText("Assume a funded childcare slot").checked).toBe(false);
  expect(screen.getByRole("combobox", { name: "Childcare county" }).textContent).toBe("Choose a county");
  await choose("Childcare county", county.label);
  const request = await saveEdit();
  expect(request[1]).toBe("CA");
  expect(request[4]).toMatchObject([{ childcareCost: 4500 }]);
  expect(request[12]).toMatchObject({ childcareCounty: county.value, ccdfSlotAvailable: false });
});

it.each([
  ["a free-care child after switching states and back", "&c=4:0", ["State", "Colorado", "California"], []],
  ["no children after switching states and back", "", ["State", "Colorado", "California"], []],
  ["a free-care child after switching countries and back", "&c=4:0", ["Country", "United Kingdom", "United States"],
    ["Do any of these apply?", "How many hours do you work?"]],
])("asks for the cleared county with %s", async (_, children, [label, away, back], earlierSteps) => {
  const county = metadata.counties.CA[0];
  await sharedResults(`#country=us&region=CA&head=15000&spouse=10000${children}&county=${county.value}`);
  expect(getCategorizedPrograms.mock.calls[0][12]).toMatchObject({ childcareCounty: county.value });
  await edit("comparison");
  await choose(label, away);
  await choose(label, back);
  earlierSteps.forEach(reviewStep);
  reviewStep("Do you pay for childcare?");
  expect(screen.getByRole("combobox", { name: "Childcare county" }).textContent).toBe("Choose a county");
  await choose("Childcare county", county.label);
  const request = await saveEdit();
  expect(request[1]).toBe("CA");
  expect(request[12]).toMatchObject({ childcareCounty: county.value });
  expect(new URLSearchParams(window.location.hash.slice(1)).get("county")).toBe(county.value);
});

it("does not ask a UK household about childcare after clearing a US county", async () => {
  await sharedResults(`#country=us&region=CA&head=15000&spouse=10000&county=${metadata.counties.CA[0].value}`);
  await edit("comparison");
  await choose("Country", "United Kingdom");
  reviewStep("Do any of these apply?");
  reviewStep("What are your housing costs?");
  reviewStep("Do you have other income or savings?");
  expect((await saveEdit())[0]).toBe("uk");
});

it("asks about childcare for a child added while correcting an age from Edit work", async () => {
  await sharedResults("#country=us&region=CA&head=15000&spouse=10000&ha=17");
  fireEvent.click(screen.getByText("Other household details"));
  const dialog = await edit("work");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
  expect(document.activeElement).toBe(screen.getByRole("alert"));
  expect(screen.getByLabelText("You age").value).toBe("17");
  changeInput("You age", "37");
  fireEvent.click(within(dialog).getByRole("button", { name: "Add child" }));
  reviewStep("Do you pay for childcare?");
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("0");
  changeInput("Child 1 annual childcare price ($)", "4500");
  fireEvent.click(screen.getByLabelText("Assume a funded childcare slot"));
  const request = await saveEdit();
  expect(request[8]).toBe(37);
  expect(request[4]).toMatchObject([{ childcareCost: 4500 }]);
});

it("saves changed earnings while preserving childcare, disability, and work answers", async () => {
  const initial = {
    regionCode: "CA", year: "2026", headIncome: 15000, spouseIncome: 10000,
    headAge: 40, spouseAge: 39, livingArrangement: "cohabiting",
    children: [{ age: 3, isDisabled: true, childcareCost: 4500, isHeadStartEnrolled: true,
      childcareHoursPerDay: 6, childcareDaysPerWeek: 3, childcareDaysPerMonth: 12 }],
    disabilityStatus: { head: true, spouse: false }, esiStatus: { head: true, spouse: false },
    ccdfSlotAvailable: false, childcareWorkHours: { head: 25, spouse: 30 },
  };
  await sharedResults(`#${encodeToHash("us", initial, false)}`);
  const first = getCategorizedPrograms.mock.calls[0];
  const dialog = await edit();
  expect(screen.queryByRole("combobox", { name: "Year" })).toBeNull();
  changeInput("You income", "22000");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes", exact: true }));
  await screen.findByText("Submitted earnings: 22000 and 10000");
  expect(screen.queryByRole("dialog")).toBeNull();
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("region", { name: "Comparison results" })));
  expect(getCategorizedPrograms).toHaveBeenCalledTimes(2);
  const saved = getCategorizedPrograms.mock.calls[1];
  expect(saved.slice(0, 4)).toEqual(["us", "CA", 22000, 10000]);
  // The form normalizes legacy omitted fields, but must retain every supplied answer.
  expect(saved[4][0]).toMatchObject(first[4][0]);
  expect(saved[5]).toEqual(first[5]);
  expect(saved[7]).toEqual(first[7]);
  expect(saved[10]).toEqual(first[10]);
  expect(saved[12]).toMatchObject({ ccdfSlotAvailable: false, childcareWorkHours: { head: 25, spouse: 30 } });
  expect(summary().textContent).toContain("22,000");
  expect(new URLSearchParams(window.location.hash.slice(1)).get("head")).toBe("22000");
});

it("asks about childcare before calculating when Edit household replaces a child of the same age", async () => {
  const care = encodeURIComponent(JSON.stringify([{ childcareCost: 4500 }]));
  await sharedResults(`#country=us&region=CA&head=15000&spouse=10000&c=5:0&ccdf_slot=0&care=${care}`);
  expect(getCategorizedPrograms.mock.calls[0][4]).toMatchObject([{ age: 5, childcareCost: 4500 }]);
  const dialog = await edit();
  fireEvent.click(within(dialog).getByRole("button", { name: "Remove child 1" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Add child" }));
  expect(screen.getByLabelText("Child 1 age").value).toBe("5");
  next();
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("0");
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  expect(getHeatmapData).toHaveBeenCalledOnce();
  changeInput("Child 1 annual childcare price ($)", "2300");
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
  await waitFor(() => expect(getHeatmapData).toHaveBeenCalledTimes(2));
  const children = getCategorizedPrograms.mock.calls[1][4];
  expect(children).toMatchObject([{ age: 5, childcareCost: 2300 }]);
  expect(children[0]).not.toHaveProperty("draftId");
  expect(getHeatmapData.mock.calls[1][2]).toEqual(children);
  const hash = new URLSearchParams(window.location.hash.slice(1));
  expect(hash.get("c")).toBe("5:0");
  expect(JSON.parse(hash.get("care"))[0]).not.toHaveProperty("draftId");
});

it("opens and saves a relevant detail without exposing or changing other household inputs", async () => {
  await sharedResults();
  fireEvent.click(screen.getByText("Other household details", { exact: true }));
  expect(screen.queryByRole("button", { name: "Edit childcare", exact: true })).toBeNull();
  expect(screen.queryByRole("button", { name: "Edit housing", exact: true })).toBeNull();
  const dialog = await edit("health and care");
  expect(screen.getByRole("checkbox", { name: "You meets SSI disability criteria" }).checked).toBe(false);
  expect(screen.queryByRole("textbox", { name: "You income" })).toBeNull();
  expect(screen.queryByRole("combobox", { name: "Year" })).toBeNull();
  fireEvent.click(screen.getByRole("checkbox", { name: "You meets SSI disability criteria" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Save changes", exact: true }));
  await waitFor(() => expect(getCategorizedPrograms).toHaveBeenCalledTimes(2));
  expect(getCategorizedPrograms.mock.calls[1].slice(0, 4)).toEqual(["us", "CA", 15000, 10000]);
  expect(getCategorizedPrograms.mock.calls[1][5]).toEqual({ head: true, spouse: false });
  expect(summary().textContent).toContain("You: SSI disability");
  expect(new URLSearchParams(window.location.hash.slice(1)).get("hd")).toBe("1");
});

it("uses grid-selected earnings in the summary and as the next edit's starting values", async () => {
  await sharedResults();
  fireEvent.click(screen.getByRole("button", { name: "Explore earnings of 30000 and 25000" }));
  expect(summary().textContent).toContain("30,000");
  expect(summary().textContent).toContain("25,000");
  expect(new URLSearchParams(window.location.hash.slice(1)).get("head")).toBe("30000");
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  await edit();
  expect(screen.getByRole("textbox", { name: "You income" }).value).toBe("30,000");
  expect(screen.getByRole("textbox", { name: "Your partner income" }).value).toBe("25,000");
});

it("retains the submitted household after a failed setup calculation and retries that snapshot", async () => {
  getCategorizedPrograms.mockRejectedValueOnce(new Error("Calculation service unavailable."));
  render(<MarriageApp initialCountry="us" />);
  reachCalculation();
  fireEvent.click(screen.getByRole("button", { name: "Calculate", exact: true }));
  expect((await screen.findByRole("alert")).textContent).toContain("Calculation service unavailable.");
  expect(screen.queryByRole("textbox", { name: "You income" })).toBeNull();
  expect(summary().textContent).toContain("45,000");
  const first = getCategorizedPrograms.mock.calls[0];
  fireEvent.click(screen.getByRole("button", { name: "Retry calculation", exact: true }));
  await screen.findByRole("region", { name: "Calculation results" });
  await waitFor(() => expect(getHeatmapData).toHaveBeenCalledOnce());
  expect(getCategorizedPrograms).toHaveBeenCalledTimes(2);
  expect(getCategorizedPrograms.mock.calls[1].slice(0, 12)).toEqual(first.slice(0, 12));
  expect(getCategorizedPrograms.mock.calls[1][12].signal).not.toBe(first[12].signal);
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["Cancel", "Escape"])("discards the entire household edit on %s from the childcare follow-up", async (dismissal) => {
  await sharedResults("#country=us&region=CA&head=15000&spouse=10000&c=3:0&year=2026&living=cohabiting");
  const hash = window.location.hash;
  const saved = summary().textContent;
  const dialog = await edit();
  changeInput("Child 1 age", "4");
  next();
  changeInput("Child 1 annual childcare price ($)", "2400");
  fireEvent.click(within(dialog).getByRole("button", { name: "Back" }));
  expect(screen.getByLabelText("Child 1 age").value).toBe("4");
  expect(within(dialog).getByRole("button", { name: "Save changes" })).toBeTruthy();
  changeInput("Child 1 age", "3");
  next();
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("2400");
  if (dismissal === "Cancel") fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  else fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit household" })));
  expect(summary().textContent).toBe(saved);
  expect(window.location.hash).toBe(hash);
  expect(getCategorizedPrograms).toHaveBeenCalledOnce();
  await edit();
  expect(screen.getByLabelText("Child 1 age").value).toBe("3");
  changeInput("Child 1 age", "4");
  next();
  expect(screen.getByLabelText("Child 1 annual childcare price ($)").value).toBe("0");
});
