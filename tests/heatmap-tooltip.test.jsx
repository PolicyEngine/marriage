/**
 * Heatmap tooltip stays inside the chart.
 *
 * The tooltip is centred on the cursor. Once it gained the per-program
 * breakdown it grew tall enough that hovering near the bottom of the chart
 * pushed half of it below the card, where `.single-heatmap { overflow: hidden }`
 * cut it off mid-row.
 *
 * These test the clamp arithmetic directly. The component measures the rendered
 * tooltip and applies the same rule, which jsdom cannot exercise because it
 * reports every element as zero-sized.
 *
 * @vitest-environment jsdom
 */

import { afterEach, describe, it, expect } from "vitest";
import { cleanup, render } from "@testing-library/react";
import Heatmap from "@/app/components/Heatmap";

const MARGIN = 8;

// Mirrors the clamp in Heatmap.jsx.
function place(cursorY, tooltipHeight, containerHeight) {
  if (tooltipHeight + MARGIN * 2 >= containerHeight) {
    return { top: MARGIN, transform: "none" };
  }
  const half = tooltipHeight / 2;
  return {
    top: Math.min(Math.max(cursorY, half + MARGIN), containerHeight - half - MARGIN),
    transform: "translateY(-50%)",
  };
}

// Where the tooltip's edges land once the transform is applied.
function bounds({ top, transform }, height) {
  const t = transform === "none" ? top : top - height / 2;
  return { top: t, bottom: t + height };
}

describe("tooltip stays within the chart", () => {
  const CONTAINER = 500;
  const TALL = 260; // roughly a tooltip with a full breakdown

  it("keeps a tall tooltip on screen when hovering near the bottom", () => {
    // The reported case: cursor low, tooltip cut off at the card edge.
    const b = bounds(place(480, TALL, CONTAINER), TALL);
    expect(b.bottom).toBeLessThanOrEqual(CONTAINER);
    expect(b.top).toBeGreaterThanOrEqual(0);
  });

  it("keeps it on screen when hovering near the top", () => {
    const b = bounds(place(5, TALL, CONTAINER), TALL);
    expect(b.top).toBeGreaterThanOrEqual(0);
    expect(b.bottom).toBeLessThanOrEqual(CONTAINER);
  });

  it("still centres on the cursor when there is room", () => {
    const p = place(250, TALL, CONTAINER);
    expect(p.top).toBe(250);
    expect(p.transform).toBe("translateY(-50%)");
  });

  it("never leaves the chart at any cursor position", () => {
    for (let y = 0; y <= CONTAINER; y += 10) {
      const b = bounds(place(y, TALL, CONTAINER), TALL);
      expect(b.top, `cursor ${y}`).toBeGreaterThanOrEqual(0);
      expect(b.bottom, `cursor ${y}`).toBeLessThanOrEqual(CONTAINER);
    }
  });

  it("pins to the top when the tooltip is taller than the chart", () => {
    // Clamping cannot fit it, so show the start rather than the middle.
    const p = place(300, 600, CONTAINER);
    expect(p.top).toBe(MARGIN);
    expect(p.transform).toBe("none");
    expect(bounds(p, 600).top).toBe(MARGIN);
  });

  it("handles a short tooltip unchanged", () => {
    const p = place(250, 60, CONTAINER);
    expect(p.top).toBe(250);
  });
});

describe("heatmap legend without hover", () => {
  afterEach(cleanup);

  it.each([
    [false, "$"],
    [false, "£"],
    [true, "$"],
    [true, "£"],
  ])("orders labels and ticks for valentine=%s and %s", (valentine, currencySymbol) => {
    const { container } = render(
      <Heatmap
        grid={[[-1000, 0], [0, 1000]]}
        count={2}
        headIncome={0}
        spouseIncome={0}
        valentine={valentine}
        currencySymbol={currencySymbol}
      />,
    );
    const bar = container.querySelector('svg rect[fill^="url("]');
    const top = Number(bar.getAttribute("y"));
    const height = Number(bar.getAttribute("height"));
    const texts = [...container.querySelectorAll("svg text")];
    function y(label) {
      // Income axes also show zero, to the left of the color bar.
      const text = texts.find((node) =>
        node.textContent === label && Number(node.getAttribute("x")) >= Number(bar.getAttribute("x")),
      );
      expect(text, label).toBeDefined();
      return Number(text.getAttribute("y"));
    }

    expect(y("Bonus")).toBeLessThan(top);
    expect(y(`${currencySymbol}1k`)).toBe(top);
    expect(y(`${currencySymbol}0`)).toBe(top + height / 2);
    expect(y(`-${currencySymbol}1k`)).toBe(top + height);
    expect(y("Penalty")).toBeGreaterThan(top + height);
  });

  it("shows only the no-change message for an all-zero grid", () => {
    const { container } = render(<Heatmap grid={[[0, 0], [0, 0]]} count={2} />);
    expect(container.textContent).toBe("No changes in net change at these income levels.");
    expect(container.querySelector("svg")).toBeNull();
  });
});
