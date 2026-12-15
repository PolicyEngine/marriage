import { afterEach, describe, expect, it, vi } from "vitest";
import { buildCellBreakdown, buildCellResults, getHeatmapData, getPrograms } from "../lib/api";
import ukMetadata from "../lib/metadata-uk.json";
import { financialChangeDrivers } from "../lib/resultDrivers";
import { computeTableData, formatProgramName, PROGRAM_DESCRIPTIONS } from "../lib/utils";

const newBenefits = {
  household_energy_payment: "Household Energy Payment",
  tax_free_childcare: "Tax-Free Childcare",
  universal_childcare_entitlement: "Free childcare (universal 15 hours)",
  extended_childcare_entitlement: "Free childcare (working parents)",
  targeted_childcare_entitlement: "Free childcare (2-year-olds, on benefits)",
  wales_childcare_offer: "Childcare Offer for Wales",
  scottish_child_payment: "Scottish Child Payment",
  best_start_grant: "Best Start Grant",
  best_start_foods: "Best Start Foods",
  winter_heating_payment: "Winter Heating Payment",
  pawhp: "Pension Age Winter Heating Payment",
};

// Preserve the original table and heatmap names independently.
const benefitNames = {
  universal_credit: ["Universal credit", "Universal Credit"],
  child_benefit: ["Child benefit", "Child Benefit"],
  housing_benefit: ["Housing benefit", "Housing Benefit"],
  pension_credit: ["Pension credit", "Pension Credit"],
  working_tax_credit: ["Working tax credit", "Working Tax Credit"],
  child_tax_credit: ["Child tax credit", "Child Tax Credit"],
  income_support: ["Income support", "Income Support"],
  jsa_income: ["JSA income", "Income-based JSA"],
  esa_income: ["ESA income", "Income-related ESA"],
  state_pension: ["State pension", "State Pension"],
  carers_allowance: ["Carers allowance", "Carer's Allowance"],
  pip: ["PIP", "Personal Independence Payment"],
  dla: ["DLA", "Disability Living Allowance"],
  attendance_allowance: ["Attendance allowance", "Attendance Allowance"],
  maternity_allowance: ["Maternity allowance", "Maternity Allowance"],
  winter_fuel_allowance: ["Winter fuel allowance", "Winter Fuel Allowance"],
  ...Object.fromEntries(Object.entries(newBenefits).map(([key, name]) => [key, [name, name]])),
};

const cell = amount => ({ married: [amount], head: [0], spouse: [0] });
const uk = { countryId: "uk", currencySymbol: "£" };

afterEach(() => vi.unstubAllGlobals());

describe("UK benefit details", () => {
  it("uses explicit names for every benefit in the table, drivers and heatmap", () => {
    const variables = Object.keys(benefitNames);
    expect(ukMetadata.benefits.map(b => b.variable).sort()).toEqual(variables.sort());
    for (const { variable, label, tableLabel } of ukMetadata.benefits) {
      const [tableName, heatmapName] = benefitNames[variable];
      expect(tableLabel ?? label, variable).toBe(tableName);
      expect(formatProgramName(variable), variable).toBe(tableName);
      const data = {
        [variable]: cell(100), household_benefits: cell(100), household_net_income: cell(100),
      };
      const results = buildCellResults("uk", data, 0, 0, 1);
      expect(computeTableData(results, "benefits", uk)[1].program).toBe(tableName);
      expect(financialChangeDrivers(results, "uk")[0].label).toBe(tableName);
      const [group] = buildCellBreakdown("uk", data, 0, 0, 1);
      expect(group.rows).toEqual([{ variable, label: heatmapName, delta: 100 }]);
    }
  });

  it("provides a tooltip for each benefit and explains the value of free hours", () => {
    for (const [name] of Object.values(benefitNames)) {
      expect(PROGRAM_DESCRIPTIONS[name], name).toBeTruthy();
      if (name.startsWith("Free childcare") || name === "Childcare Offer for Wales") {
        expect(PROGRAM_DESCRIPTIONS[name]).toMatch(/worth|value/);
        expect(PROGRAM_DESCRIPTIONS[name]).toMatch(/no .*cash/);
      }
    }
  });

  it("requests the new outputs on the right entities for the table and heatmap", async () => {
    const outputs = {
      people: ["tax_free_childcare", "universal_childcare_entitlement", "targeted_childcare_entitlement",
        "scottish_child_payment", "best_start_foods"],
      benunits: ["extended_childcare_entitlement", "wales_childcare_offer", "best_start_grant", "winter_heating_payment"],
      households: ["household_energy_payment", "pawhp"],
    };
    // Stop at the request boundary. No service or simulated response is needed.
    const fetch = vi.fn().mockRejectedValue(new Error("request captured"));
    vi.stubGlobal("fetch", fetch);
    const children = [{ age: 1 }, { age: 3 }];
    await expect(getPrograms("uk", "ENGLAND", 25000, {}, 12000, children, "2026")).rejects.toThrow("request captured");
    await expect(getHeatmapData("uk", "ENGLAND", children, {}, "2026")).rejects.toThrow("request captured");
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [, { body }] of fetch.mock.calls) {
      const { household } = JSON.parse(body);
      for (const [group, variables] of Object.entries(outputs)) {
        for (const entity of Object.values(household[group])) {
          const requested = Object.keys(newBenefits).filter(key => key in entity);
          expect(requested.sort(), group).toEqual([...variables].sort());
          for (const key of variables) expect(entity[key]).toEqual({ 2026: null });
        }
      }
    }
  });

  it("shows Scottish Child Payment without a fallback when the named rows add up", () => {
    const results = buildCellResults("uk", {
      household_benefits: cell(1466.4), scottish_child_payment: cell(1466.4),
    }, 0, 0, 1);
    expect(computeTableData(results, "benefits", uk).map(row => [row.program, row.married])).toEqual([
      ["Total benefits", "£1,466"], ["Scottish Child Payment", "£1,466"],
    ]);
  });

  it("keeps only the unnamed amount in the table fallback", () => {
    const results = buildCellResults("uk", {
      household_benefits: cell(125), household_energy_payment: cell(100),
    }, 0, 0, 1);
    expect(computeTableData(results, "benefits", uk).map(row => [row.program, row.rawDelta])).toEqual([
      ["Total benefits", 125], ["Household Energy Payment", 100], ["Other Benefits", 25],
    ]);
  });
});

it("keeps US table names, service exclusions and the existing fallback", () => {
  const results = buildCellResults("us", {
    household_benefits: cell(350), snap: cell(200), social_security: cell(100), head_start: cell(500),
  }, 0, 0, 1);
  const rows = computeTableData(results, "benefits", { countryId: "us" });
  expect(rows.map(row => [row.program, row.delta])).toEqual([
    ["Total benefits", "+$350"], ["Social security", "+$100"], ["SNAP", "+$200"], ["Other Benefits", "+$50"],
  ]);
});
