// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { calculationResponse, calculationRoute, setupUrl } from "../e2e/journey-fixture.mjs";
import { getCategorizedPrograms, getHeatmapData } from "../lib/api";

afterEach(() => vi.unstubAllGlobals());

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

it.each([["us", "CA"], ["uk", "ENGLAND"]])("intercepts %s household and income grid requests with complete series", async (country, region) => {
  vi.stubGlobal("fetch", vi.fn(async (url, options) => {
    expect(options.method).toBe("POST");
    expect(url.match(calculationRoute)?.[1]).toBe(country);
    const request = JSON.parse(options.body);
    expect(request.accounting_version).toBe(1);
    return { ok: true, json: async () => calculationResponse(request.household) };
  }));
  const children = [{ age: 3 }];
  const results = await getCategorizedPrograms(country, region, 21000, 30000, children, {}, "2026");
  expect(results.married.aggregates.financialResources).toBe(32000);
  const grid = await getHeatmapData(country, region, children, {}, "2026");
  expect(grid.programData.financial_resources.married).toHaveLength(grid.count ** 2);
});
