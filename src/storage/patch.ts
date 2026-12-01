import { readTextFile, writeTextFile, deleteFile, fileExists } from "./fs-access";

type FileOperation = { kind: "add" | "update" | "delete"; path: string; content?: string };
const MARKER = /^\*\*\* (?:Add File|Update File|Delete File): (.+)$/;
function normalizePath(value: string): string {
  const path = value.trim().replace(/\\/g, "/");
  if (!path || path.startsWith("/") || /^[A-Za-z]:/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) throw new Error(`Unsafe project path: ${value}`);
  return path;
}
function parseHunks(lines: string[], start: number, original: string): { content: string; next: number } {
  const hadFinalNewline = original.endsWith("\n");
  const normalized = original.replace(/\r\n/g, "\n");
  const output = normalized ? normalized.split("\n") : [];
  if (hadFinalNewline) output.pop();
  let cursor = 0;
  let i = start;
  while (i < lines.length && !MARKER.test(lines[i] ?? "") && lines[i] !== "*** End Patch") {
    if (!lines[i]?.startsWith("@@")) { i++; continue; }
    i++;
    const oldLines: string[] = [];
    const newLines: string[] = [];
    while (i < lines.length && !MARKER.test(lines[i] ?? "") && lines[i] !== "*** End Patch" && !lines[i]?.startsWith("@@")) {
      const line = lines[i] ?? "";
      if (line === "*** End of File") { i++; continue; }
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === " ") { oldLines.push(body); newLines.push(body); }
      else if (prefix === "-") oldLines.push(body);
      else if (prefix === "+") newLines.push(body);
      else if (line.trim()) throw new Error(`Invalid patch line: ${line}`);
      i++;
    }
    if (!oldLines.length && !newLines.length) continue;
    let found = -1;
    for (let at = cursor; at <= output.length - oldLines.length; at++) {
      if (oldLines.every((line, offset) => output[at + offset] === line)) { found = at; break; }
    }
    if (found < 0 && oldLines.length === 0) found = cursor;
    if (found < 0) throw new Error(`Patch context did not match near hunk ${i}`);
    output.splice(found, oldLines.length, ...newLines);
    cursor = found + newLines.length;
  }
  const content = output.join("\n") + (hadFinalNewline ? "\n" : "");
  return { content, next: i };
}
export function parsePatch(patch: string): FileOperation[] {
  const lines = patch.replace(/\r\n/g, "\n").trim().split("\n");
  if (lines.shift()?.trim() !== "*** Begin Patch" || lines.pop()?.trim() !== "*** End Patch") throw new Error("Patch must start with *** Begin Patch and end with *** End Patch");
  const operations: FileOperation[] = [];
  let i = 0;
  while (i < lines.length) {
    const marker = MARKER.exec(lines[i] ?? "");
    if (!marker) { if (!(lines[i] ?? "").trim()) { i++; continue; } throw new Error(`Unexpected patch line ${i + 2}: ${lines[i]}`); }
    const kind = lines[i]!.startsWith("*** Add") ? "add" : lines[i]!.startsWith("*** Delete") ? "delete" : "update";
    const path = normalizePath(marker[1]!);
    i++;
    if (kind === "delete") { operations.push({ kind, path }); continue; }
    if (kind === "add") {
      const added: string[] = [];
      while (i < lines.length && !MARKER.test(lines[i] ?? "")) {
        const line = lines[i++]!;
        if (!line.startsWith("+")) throw new Error(`Added file lines must start with +: ${line}`);
        added.push(line.slice(1));
      }
      operations.push({ kind, path, content: added.join("\n") + (added.length ? "\n" : "") });
      continue;
    }
    operations.push({ kind, path, content: "" });
    const begin = i;
    while (i < lines.length && !MARKER.test(lines[i] ?? "")) i++;
    (operations[operations.length - 1] as FileOperation & { patchLines?: string[] }).patchLines = lines.slice(begin, i);
  }
  return operations;
}
export async function applyPatch(patch: string): Promise<{ added: string[]; modified: string[]; deleted: string[] }> {
  const operations = parsePatch(patch) as Array<FileOperation & { patchLines?: string[] }>;
  const changes: Array<{ path: string; before: string | null; after: string | null }> = [];
  const seenPaths = new Set<string>();
  const summary = { added: [] as string[], modified: [] as string[], deleted: [] as string[] };
  for (const operation of operations) {
    if (seenPaths.has(operation.path)) throw new Error(`Patch contains multiple operations for ${operation.path}`);
    seenPaths.add(operation.path);
    const exists = await fileExists(operation.path);
    if (operation.kind === "add") {
      if (exists) throw new Error(`Cannot add existing file: ${operation.path}`);
      changes.push({ path: operation.path, before: null, after: operation.content ?? "" }); summary.added.push(operation.path);
    } else if (operation.kind === "delete") {
      if (!exists) throw new Error(`Cannot delete missing file: ${operation.path}`);
      changes.push({ path: operation.path, before: await readTextFile(operation.path), after: null }); summary.deleted.push(operation.path);
    } else {
      if (!exists) throw new Error(`Cannot update missing file: ${operation.path}`);
      const before = await readTextFile(operation.path);
      const lines = operation.patchLines ?? [];
      const result = parseHunks(lines, 0, before).content;
      changes.push({ path: operation.path, before, after: result }); summary.modified.push(operation.path);
    }
  }
  const committed: typeof changes = [];
  try {
    for (const change of changes) {
      if (change.after === null) await deleteFile(change.path);
      else await writeTextFile(change.path, change.after);
      committed.push(change);
    }
  } catch (error) {
    for (const change of committed.reverse()) {
      if (change.before === null) await deleteFile(change.path).catch(() => undefined);
      else await writeTextFile(change.path, change.before).catch(() => undefined);
    }
    throw error;
  }
  return summary;
}
