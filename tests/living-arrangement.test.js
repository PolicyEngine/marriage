import { afterEach, describe, expect, it, vi } from "vitest";
import { createSituation, getCategorizedPrograms, getHeatmapData, buildCellResults, buildCellBreakdown } from "../lib/api";
import { computeTableData, unmarriedTotal } from "../lib/utils";
import metadata from "../lib/metadata.json";

const extras = { livingArrangement: "cohabiting" };
const situation = (options = extras) => createSituation(
  "us", "CA", 20000, {}, 10000, [{ age: 5 }], "2026", {}, 40, 40, {}, false, options,
);

afterEach(() => vi.unstubAllGlobals());

// Populate each requested output, with different tax-unit values and a joint
// grid that cannot be reconstructed by adding independent income lines.
function mockApi() {
  const requests = [];
  vi.stubGlobal("fetch", vi.fn(async (_url, options) => {
    const s = JSON.parse(options.body).household;
    requests.push(structuredClone(s));
    const joint = Object.keys(s.tax_units).length === 2;
    const count = s.axes?.[0][0].count || 1;
    const length = s.axes?.length === 2 ? count * count : count;
    for (const [container, entities] of Object.entries(s)) {
      if (container === "axes") continue;
      Object.values(entities).forEach((entity, entityIdx) => {
        for (const [variable, periods] of Object.entries(entity)) {
          if (periods?.["2026"] !== null) continue;
          periods["2026"] = Array.from({ length }, (_, apiIdx) => {
            // These fixtures contain no paid care. Preserve that premise when
            // the API also requests childcare costs and assistance outputs.
            if (["childcare_expenses", "child_care_subsidies", "vt_ccfap_family_share"].includes(variable)) return 0;
            // API axes are first-axis-fastest; the UI's storage is head-major.
            const idx = s.axes?.length === 2
              ? (apiIdx % count) * count + Math.floor(apiIdx / count) : apiIdx;
            return container === "tax_units" ? 100 * (entityIdx + 1) :
              joint ? 200 + idx * idx : 1000 + idx;
          });
        }
      });
    }
    const series = {};
    for (const [container, entities] of Object.entries(s)) {
      if (container === "axes") continue;
      for (const entity of Object.values(entities)) {
        for (const [variable, periods] of Object.entries(entity)) {
          const values = periods?.["2026"];
          if (!Array.isArray(values)) continue;
          const total = series[variable] ||= new Array(length).fill(0);
          values.forEach((value, i) => total[i] += value);
        }
      }
    }
    for (const variable of ["childcare_gross_cost", "childcare_out_of_pocket", "childcare_cost_deducted",
      "childcare_provider_payment", "childcare_family_share", "head_start_service_value", "early_head_start_service_value",
      "household_market_income", "household_health_costs"]) series[variable] = new Array(length).fill(0);
    series.financial_resources = [...series.household_net_income];
    series.healthcare_service_value = [...series.healthcare_benefit_value];
    series.early_education_service_value = new Array(length).fill(0);
    series.combined_resources = series.financial_resources.map((v, i) => v + series.healthcare_service_value[i]);
    return { ok: true, json: async () => ({ result: s, model_version: metadata.modelVersion,
      accounting: {version: 1, axis_order: "first_axis_fastest", series} }) };
  }));
  return requests;
}

describe("cohabiting comparison", () => {
  it("keeps shared SNAP resources but separates tax and marital units", () => {
    const s = situation();
    expect(Object.values(s.households)).toHaveLength(1);
    expect(Object.values(s.spm_units)).toHaveLength(1);
    expect(s.spm_units["your spm_unit"].members).toEqual(["you", "your partner", "child_1"]);
    expect(s.tax_units["your tax unit"].members).toEqual(["you", "child_1"]);
    expect(s.tax_units["your partner's tax unit"].members).toEqual(["your partner"]);
    expect(s.marital_units["your marital unit"].members).toEqual(["you"]);
    expect(s.marital_units["your partner's marital unit"].members).toEqual(["your partner"]);
    expect(s.tax_units["your partner's tax unit"].tax_unit_id["2026"]).not.toBe(s.tax_units["your tax unit"].tax_unit_id["2026"]);
    expect(s.people.you.own_children_in_household["2026"]).toBe(1);
    expect(s.people["your partner"].own_children_in_household["2026"]).toBe(1);
  });

  it("retains the legacy married situation unless the counterfactual is requested", () => {
    expect(Object.values(situation({}).tax_units)).toHaveLength(1);
  });

  it("requests and sums both tax units, including state credit details", async () => {
    const requests = mockApi();
    const r = await getCategorizedPrograms("us", "CA", 20000, 10000, [{ age: 5 }], {}, "2026", {}, 40, 40, {}, false, extras);
    expect(requests).toHaveLength(2);
    expect(Object.values(requests[0].tax_units)).toHaveLength(1);
    expect(Object.values(requests[1].tax_units)).toHaveLength(2);
    expect(r).not.toHaveProperty("headSingle");
    expect(r.unmarried.credits.eitc).toBe(300);
    expect(r.unmarried.stateCredits.CalEITC).toBe(300);
  });

  it("uses the whole two-income counterfactual in grids, cells, and tooltips", async () => {
    const requests = mockApi();
    const grid = await getHeatmapData("us", "CA", [], {}, "2026", {}, 20000, 10000, 40, 40, {}, false, extras);
    expect(requests).toHaveLength(2);
    expect(requests[1].axes).toHaveLength(2);
    const h = 2, p = 3, idx = h * grid.count + p;
    const delta = (1000 + idx) - (200 + idx * idx);
    expect(grid.grids["net income"][p][h]).toBe(delta);
    const cell = buildCellResults("us", grid.programData, h, p, grid.count, grid.stateCreditEntries, extras);
    expect(cell.unmarried.aggregates.householdNetIncome).toBe(200 + idx * idx);
    expect(cell.unmarried.credits.eitc).toBe(300);
    const rows = buildCellBreakdown("us", grid.programData, h, p, grid.count, Infinity).flatMap(g => g.rows);
    expect(rows.find(r => r.variable === "snap").delta).toBe(delta);
  });

  it("shows household totals without attributing shared benefits to either partner", async () => {
    mockApi();
    const r = await getCategorizedPrograms("us", "CA", 20000, 10000, [], {}, "2026", {}, 40, 40, {}, false, extras);
    expect(unmarriedTotal(r, "credits", "eitc")).toBe(300);
    r.married.aggregates.householdNetIncome = 89352.69;
    r.married.aggregates.financialResources = 89352.69;
    r.unmarried.aggregates.householdNetIncome = 90554.33;
    r.unmarried.aggregates.financialResources = 90554.33;
    expect(computeTableData(r, "summary")[0].delta).toBe("-$1,202");
    for (const tab of ["summary", "benefits", "credits", "taxes"]) {
      const rows = computeTableData(r, tab);
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every(row => row.headSingle === null && row.spouseSingle === null)).toBe(true);
      expect(rows.every(row => Number.isFinite(row.rawDelta))).toBe(true);
    }
  });
});

it.each([[false, false], [true, false], [false, true], [true, true]])(
  "maps blindness for head=%s and spouse=%s in scalar and grid requests",
  async (head, spouse) => {
    const requests = mockApi();
    function checkAdults(request, flags) {
      expect(Object.keys(request.people)).toHaveLength(flags.length);
      flags.forEach((flag, index) => {
        const person = request.people[index ? "your partner" : "you"];
        expect(person.is_blind).toEqual({ 2026: flag });
        expect(person.is_disabled).toEqual({ 2026: false });
        expect(person.meets_ssi_disability_criteria).toEqual({ 2026: false });
      });
    }
    for (const livingArrangement of ["cohabiting", "separate"]) {
      const options = { livingArrangement, blindStatus: { head, spouse } };
      await getCategorizedPrograms("us", "CA", 24000, 17000, [], {}, "2026", {}, 38, 57, {}, false, options);
      await getHeatmapData("us", "CA", [], {}, "2026", {}, 24000, 17000, 38, 57, {}, false, options);
      for (const grid of [false, true]) {
        const group = requests.splice(0, livingArrangement === "cohabiting" ? 2 : 3);
        for (const request of group) expect(Boolean(request.axes)).toBe(grid);
        checkAdults(group[0], [head, spouse]);
        if (livingArrangement === "cohabiting") {
          checkAdults(group[1], [head, spouse]);
        } else {
          checkAdults(group[1], [head]);
          checkAdults(group[2], [spouse]);
        }
      }
      expect(requests).toHaveLength(0);
    }
  },
);
