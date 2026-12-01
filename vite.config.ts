import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        background: resolve(process.cwd(), "src/background/index.ts"),
        offscreen: resolve(process.cwd(), "src/offscreen/offscreen.html"),
        options: resolve(process.cwd(), "src/options/options.html")
      },
      output: {
        entryFileNames: (chunk) => chunk.name === "background" ? "background.js" : chunk.name === "content" ? "content.js" : "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]"
      }
    }
  }
});
