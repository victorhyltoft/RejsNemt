import type { NextConfig } from "next";

const config: NextConfig = {
  outputFileTracingIncludes: { "/api/**": ["./data/**"] },
  // The AMQP client is loaded by Node as is, not bundled.
  serverExternalPackages: ["@azure/service-bus", "@azure/identity"],
};

export default config;
