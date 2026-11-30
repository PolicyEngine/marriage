// @vitest-environment node

import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const configPath = require.resolve("../next.config.js");
const directVisit = [
  { type: "header", key: "x-forwarded-host", value: "marriage-zeta-beryl\\.vercel\\.app" },
];
const ukDirectVisit = [...directVisit, { type: "query", key: "country", value: "uk" }];

afterEach(() => {
  delete require.cache[configPath];
  vi.unstubAllEnvs();
});

it.each([
  ["the default base path", undefined, "/us/marriage"],
  ["an empty base path", "", undefined],
])("loads the ordered direct-host redirects with %s", async (_, envBasePath, basePath) => {
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", envBasePath);
  const config = require(configPath);

  expect(config.basePath).toBe(basePath);
  expect(await config.redirects()).toStrictEqual([
    {
      source: "/",
      has: ukDirectVisit,
      destination: "https://www.policyengine.org/uk/marriage",
      permanent: true,
    },
    {
      source: "/:path*",
      has: ukDirectVisit,
      destination: "https://www.policyengine.org/uk/marriage/:path*",
      permanent: true,
    },
    {
      source: "/",
      basePath: false,
      has: directVisit,
      destination: "https://www.policyengine.org/us/marriage",
      permanent: true,
    },
    {
      source: "/",
      has: directVisit,
      destination: "https://www.policyengine.org/us/marriage",
      permanent: true,
    },
    {
      source: "/:path*",
      has: directVisit,
      destination: "https://www.policyengine.org/us/marriage/:path*",
      permanent: true,
    },
  ]);
});
