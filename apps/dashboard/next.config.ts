import { join } from "node:path";
import type { NextConfig } from "next";

const config: NextConfig = {
  output: "standalone",
  outputFileTracingRoot: join(import.meta.dirname, "../.."),
  transpilePackages: ["@ovxa/api-client"],
  poweredByHeader: false,
  agentRules: false,
  experimental: { agentUpgrade: false },
  // The browser only talks to this origin, so the session cookie stays
  // first-party. Compression would hold back the live event stream.
  compress: false,
  rewrites: () =>
    Promise.resolve([
      { source: "/api/:path*", destination: `${process.env["OVXA_API_URL"] ?? "http://localhost:4000"}/api/:path*` },
    ]),
  headers: () =>
    Promise.resolve([
      {
        source: "/:path*",
        headers: [
          { key: "x-content-type-options", value: "nosniff" },
          { key: "referrer-policy", value: "same-origin" },
          { key: "content-security-policy", value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
        ],
      },
    ]),
};

export default config;
