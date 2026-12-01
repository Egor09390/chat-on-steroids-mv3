import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
const root = path.resolve("dist");
const files = {};
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full);
    else files[path.relative(root, full).replaceAll(path.sep, "/")] = new Uint8Array(await readFile(full));
  }
}
await walk(root);
await writeFile("chat-on-steroids-mv3.zip", zipSync(files, { level: 9 }));
console.log(`Packaged ${Object.keys(files).length} files.`);
