/** @type {import('next').NextConfig} */

// Production: path-scoped assets under /us/marriage/ so the app can be served
// as a multizone under policyengine.org/us/marriage via next.config.ts rewrites
// in policyengine-app-v2/website.
// Local dev: set NEXT_PUBLIC_BASE_PATH="" to run at localhost root.
const basePath =
  process.env.NEXT_PUBLIC_BASE_PATH === ""
    ? undefined
    : process.env.NEXT_PUBLIC_BASE_PATH || "/us/marriage";

const US_URL = "https://www.policyengine.org/us/marriage";
const UK_URL = "https://www.policyengine.org/uk/marriage";
const directVisit = [
  { type: "header", key: "x-forwarded-host", value: "marriage-zeta-beryl\\.vercel\\.app" },
];
const ukDirectVisit = [
  ...directVisit,
  { type: "query", key: "country", value: "[uU][kK]" },
];

const nextConfig = {
  ...(basePath ? { basePath } : {}),
  output: "standalone",
  reactStrictMode: true,
  async redirects() {
    return [
      // Match UK links before the general US rules.
      {
        source: "/",
        has: ukDirectVisit,
        destination: UK_URL,
        permanent: true,
      },
      {
        source: "/:path*",
        has: ukDirectVisit,
        destination: `${UK_URL}/:path*`,
        permanent: true,
      },
      // The host root is outside the app's base path.
      {
        source: "/",
        basePath: false,
        has: directVisit,
        destination: US_URL,
        permanent: true,
      },
      {
        source: "/",
        has: directVisit,
        destination: US_URL,
        permanent: true,
      },
      {
        source: "/:path*",
        has: directVisit,
        destination: `${US_URL}/:path*`,
        permanent: true,
      },
    ];
  },
};

module.exports = nextConfig;
