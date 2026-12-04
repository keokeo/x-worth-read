import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: ["pg", "undici"],
  poweredByHeader: false,
};

export default nextConfig;
