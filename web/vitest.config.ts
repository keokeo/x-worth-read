import { defineConfig } from "vitest/config";
import path from "node:path";

export default defineConfig({
  // tsconfig 使用 jsx: preserve（交给 Next 编译）；单测渲染组件时用 React 17+ 自动运行时
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
