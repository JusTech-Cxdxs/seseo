import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)), "server-only": fileURLToPath(new URL("./tests/server-only-stub.ts", import.meta.url)) } },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30_000,
    env: {
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://seseo:seseo@localhost:5432/seseo_test",
      AUTH_SECRET: "test-secret-0123456789abcdef0123456789abcdef",
      APP_URL: "http://localhost:3000",
      SESEO_DELIVERY: "dry-run",
      SESEO_REPLY_DEBOUNCE_MS: "0",
      ANTHROPIC_API_KEY: "",
      META_APP_SECRET: "test-app-secret",
      NODE_ENV: "test",
    },
    globalSetup: ["tests/integration/global-setup.ts"],
  },
});
