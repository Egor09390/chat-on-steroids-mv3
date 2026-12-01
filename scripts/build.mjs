import { build as viteBuild } from "vite";
import { build as esbuild } from "esbuild";
import { copyFile, cp, mkdir } from "node:fs/promises";

await viteBuild();
await esbuild({ entryPoints: ["src/content/index.ts"], bundle: true, format: "iife", target: "chrome116", outfile: "dist/content.js", sourcemap: false });
await copyFile("manifest.json", "dist/manifest.json");
await mkdir("dist/icons", { recursive: true });
for (const directory of ["layout-previews", "setup-images", "browser-icons", "flags"]) {
  await cp(`src/options/${directory}`, `dist/src/options/${directory}`, { recursive: true, force: true });
}
console.log("Built the MV3 extension into dist/");
