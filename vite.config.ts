import { defineConfig } from "vite";

export default defineConfig({
  server: { port: 5291, strictPort: true },
  build: { target: "es2022", outDir: "dist", chunkSizeWarningLimit: 900 },
});
