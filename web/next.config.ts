import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg", "undici", "webxtract"],
  poweredByHeader: false,
};

export default nextConfig;
