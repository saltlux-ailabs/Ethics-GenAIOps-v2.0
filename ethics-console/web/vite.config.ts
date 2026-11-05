// 개발 서버는 /api를 콘솔 Node 서버로 넘긴다(CONSOLE_SERVER_URL, 기본 http://127.0.0.1:4000)
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

declare const process: { env: Record<string, string | undefined> };

export default defineConfig({
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": process.env.CONSOLE_SERVER_URL ?? "http://127.0.0.1:4000" },
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.ts"],
  },
});
