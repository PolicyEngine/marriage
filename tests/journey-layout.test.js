// @vitest-environment node
import { readFileSync } from "node:fs";
import postcss from "postcss";
import { expect, it } from "vitest";

const styles = postcss.parse(readFileSync(new URL("../app/globals.css", import.meta.url), "utf8"));
const mobile = styles.nodes.find(rule => rule.name === "media" && rule.params === "(max-width: 600px)"
  && rule.nodes.some(child => child.selector === ".journey-progress ol"));

function property(scope, selector, name) {
  const rule = scope.nodes.find(rule => rule.selectors?.includes(selector));
  return rule?.nodes.find(decl => decl.prop === name)?.value;
}

it("keeps step navigation usable and lets three edit actions wrap on narrow screens", () => {
  expect(property(mobile, ".journey-progress ol", "display")).toBe("grid");
  expect(property(mobile, ".journey-actions", "flex-wrap")).toBe("wrap");
  expect(property(mobile, ".journey-actions .journey-next", "min-width")).toBe("min-content");
});

it("stacks the shared review rows and allows long totals to wrap", () => {
  expect(property(mobile, ".household-summary-primary", "grid-template-columns")).toBe("minmax(0, 1fr)");
  expect(property(styles, ".household-summary .pe-wizard-review-item-value", "overflow-wrap")).toBe("anywhere");
});

it("lets paired money fields shrink and stacks long labels on phones", () => {
  expect(property(styles, ".journey-form .sf-field input", "min-width")).toBe("0");
  expect(property(mobile, ".journey-form .sf-extra .sf-row", "flex-direction")).toBe("column");
  expect(property(mobile, ".journey-form .sf-group .sf-row", "flex-direction")).toBe("column");
  expect(property(mobile, ".journey-form .sf-money", "width")).toBe("100%");
});

it("applies child age dimensions only to the number input, leaving toggle hit areas alone", () => {
  expect(property(styles, '.journey-form .sf-child input[type="number"]', "width")).toBe("52px");
  expect(property(styles, ".journey-form .sf-child input", "width")).toBeUndefined();
});
