// @vitest-environment node

import { createRequire } from "node:module";
import { afterEach, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
// Set up the Node globals that Next normally initializes before its test API loads.
require("next/dist/server/node-environment-baseline");
const { unstable_getResponseFromNextConfig } = require("next/experimental/testing/server");
const configPath = require.resolve("../next.config.js");
const directVisit = [
  { type: "header", key: "x-forwarded-host", value: "marriage-zeta-beryl\\.vercel\\.app" },
];
const ukDirectVisit = [
  ...directVisit,
  { type: "query", key: "country", value: "[uU][kK]" },
];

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

const vercelHost = "marriage-zeta-beryl.vercel.app";

it.each([
  [
    "/us/marriage?country=UK",
    vercelHost,
    308,
    "https://www.policyengine.org/uk/marriage?country=UK",
  ],
  [
    "/us/marriage/example/deep?country=Uk&ref=smoke",
    vercelHost,
    308,
    "https://www.policyengine.org/uk/marriage/example/deep?country=Uk&ref=smoke",
  ],
  ["/us/marriage?country=UK", "www.policyengine.org", 200, null],
  ["/us/marriage?country=UK", "marriage-preview.vercel.app", 200, null],
])("routes %s with forwarded host %s", async (path, host, status, location) => {
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", undefined);

  const response = await unstable_getResponseFromNextConfig({
    url: `https://${vercelHost}${path}`,
    nextConfig: require(configPath),
    headers: { "x-forwarded-host": host },
  });

  expect(response.status).toBe(status);
  expect(response.headers.get("location")).toBe(location);
});
