import { readFileSync } from "node:fs";

const metadata = JSON.parse(
  readFileSync(new URL("../lib/metadata.json", import.meta.url), "utf8"),
);
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/accounting.json", import.meta.url), "utf8"),
);

// Match only root API paths, independently of the page's base path. A deployment
// with a path prefix in its API URL needs this pattern updated to include it.
export const calculationRoute = /^\/(us|uk)\/calculate$/;

export function isAnalyticsUrl({ origin, hostname, pathname }) {
  return origin === "https://www.googletagmanager.com"
    || hostname.endsWith(".google-analytics.com")
    || hostname === "analytics.google.com"
    || (hostname === "www.google.com" && pathname === "/g/collect")
    || hostname === "stats.g.doubleclick.net";
}

export function handleJourneyRoute(route, { requests, blockedPosts }) {
  const request = route.request();
  const url = new URL(request.url());
  if (isAnalyticsUrl(url)) return route.abort();
  if (request.method() !== "POST") return route.continue();
  const country = url.pathname.match(calculationRoute)?.[1];
  if (!country) {
    blockedPosts.push(request.url());
    return route.abort();
  }
  const payload = request.postDataJSON();
  requests.push({ ...payload, country });
  return route.fulfill({ json: calculationResponse(payload.household) });
}

export function calculationResponse(situation) {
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
  // Encode the service's first-axis-fastest order in the synthetic incomes.
  // Different increments keep both axes visible after subtracting the singles.
  if (situation.axes) {
    const increment = situation.axes.length;
    for (const variable of ["financial_resources", "combined_resources", "household_net_income", "household_net_income_including_health_benefits"]) {
      series[variable] = series[variable].map((value, index) => value + increment * index);
    }
  }
  return {
    model_version: metadata.modelVersion,
    result: situation,
    accounting: { version: 1, axis_order: "first_axis_fastest", series },
  };
}

export function setupUrl(baseURL, country) {
  const url = new URL(baseURL);
  url.hash = "";
  if (
    url.hostname === "policyengine.org" ||
    url.hostname === "www.policyengine.org"
  ) {
    url.pathname = `/${country}/marriage`;
  } else if (url.hostname.endsWith(".vercel.app") && url.pathname === "/") {
    // At the direct host root the redirect always selects the US.
    url.pathname = "/us/marriage";
  }
  url.searchParams.set("country", country);
  return url.toString();
}
