import { defineConfig } from "vite"

// The server half runs inside OpenCode's sidecar (Bun), so it stays ESM and
// keeps host modules external. The GUI is built separately by vite.config.ts.
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: false,
    target: "node20",
    minify: false,
    sourcemap: false,
    lib: {
      entry: "src/server.ts",
      formats: ["es"],
      fileName: () => "server.js",
    },
    rollupOptions: {
      external: (id) =>
        id === "effect" ||
        id.startsWith("effect/") ||
        id === "electron" ||
        id === "@opencode/plugin" ||
        id.startsWith("@opencode/") ||
        id.startsWith("node:"),
      output: { inlineDynamicImports: true },
    },
  },
})
