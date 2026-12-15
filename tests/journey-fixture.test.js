// @vitest-environment node
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { calculationResponse, calculationRoute, setupUrl } from "../e2e/journey-fixture.mjs";
import { getCategorizedPrograms, getHeatmapData } from "../lib/api";

afterEach(() => vi.unstubAllGlobals());

it("uploads artifacts after a browser pass or failure and skips them if the browser never ran", () => {
  const workflow = readFileSync(new URL("../.github/workflows/browser-journey.yml", import.meta.url), "utf8");
  const steps = workflow.split(/^ +- /m);
  const browser = steps.find(step => step.includes("run: bun run test:browser"));
  const upload = steps.find(step => step.includes("uses: actions/upload-artifact@"));
  expect(browser).toMatch(/^ +id: journey$/m);
  expect(upload).toContain("if: always() && (steps.journey.outcome == 'success' || steps.journey.outcome == 'failure')");
});

it.each([
  ["https://marriage-zeta-beryl.vercel.app/", "/us/marriage"],
  ["https://preview.vercel.app/", "/us/marriage"],
  ["https://www.policyengine.org/us/marriage", "/uk/marriage"],
  ["http://127.0.0.1:3100/us/marriage", "/us/marriage"],
])("opens UK setup from %s without reusing a shared result", (base, path) => {
  const url = new URL(setupUrl(base + "?country=us#head=20000", "uk"));
  expect(url.pathname).toBe(path);
  expect(url.searchParams.get("country")).toBe("uk");
  expect(url.hash).toBe("");
});

function expectFiniteSeries(values, length) {
  expect(values).toHaveLength(length);
  expect(Array.from(values).every(Number.isFinite)).toBe(true);
}

it.each([["us", "CA"], ["uk", "ENGLAND"]])("intercepts %s household and income grid requests with complete series", async (country, region) => {
  const households = [];
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    expect(options.method).toBe("POST");
    expect(new URL(url).pathname.match(calculationRoute)?.[1]).toBe(country);
    const request = JSON.parse(options.body);
    expect(request.accounting_version).toBe(1);
    households.push(request.household);
    return { ok: true, json: async () => calculationResponse(request.household) };
  }));
  const children = [{ age: 3 }];
  const results = await getCategorizedPrograms(country, region, 21000, 30000, children, {}, "2026");
  expect(results.married.aggregates.financialResources).toBe(32000);
  households.length = 0;
  const grid = await getHeatmapData(country, region, children, {}, "2026");
  const income = { name: "employment_income", count: 33, min: 0, max: 80000, period: "2026" };
  const couples = households.filter(({ people }) => people["your partner"]);
  const singles = households.filter(({ people }) => !people["your partner"]);
  expect(couples).toHaveLength(1);
  expect(couples[0].axes).toEqual([[{ ...income, index: 0 }], [{ ...income, index: 1 }]]);
  expect(singles).toHaveLength(2);
  for (const single of singles) expect(single.axes).toEqual([[income]]);

  const { count, programData, grids } = grid;
  expect(count).toBe(33);
  const { married, head, spouse } = programData.financial_resources;
  expectFiniteSeries(married, count ** 2);
  expectFiniteSeries(head, count);
  expectFiniteSeries(spouse, count);
  // In the parsed series, the partner's income varies fastest.
  expect(married[1]).toBe(32000 + 2 * count);
  expect(married[count]).toBe(32000 + 2);
  expect(head[1]).toBe(32001);
  expect(spouse[1]).toBe(32001);
  for (const series of Object.values(programData)) {
    for (const values of Object.values(series)) {
      expect(Array.from(values).every(Number.isFinite)).toBe(true);
    }
  }
  for (const rows of Object.values(grids)) {
    expect(rows).toHaveLength(count);
    for (const row of rows) expectFiniteSeries(row, count);
  }
  // The chart uses partner rows and head columns.
  expect(grids["net income"][1][0]).toBe(married[1] - head[0] - spouse[1]);
  expect(grids["net income"][0][1]).toBe(married[count] - head[1] - spouse[0]);
});
