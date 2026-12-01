import { getProjectHandle, getProjectName, getValue, saveProjectHandle, setValue } from "./indexed-db";

export type ProjectPermission = PermissionState | "missing";
export interface FileEntry { path: string; kind: "file" | "directory"; size?: number; }
type PermissionHandle = FileSystemDirectoryHandle & { queryPermission(options?: { mode?: "read" | "readwrite" }): Promise<PermissionState>; requestPermission(options?: { mode?: "read" | "readwrite" }): Promise<PermissionState>; };
let cachedRoot: FileSystemDirectoryHandle | null = null;
let cachedReadOnly: boolean | null = null;
async function loadRoot(): Promise<FileSystemDirectoryHandle | undefined> { if (cachedRoot) return cachedRoot; cachedRoot = (await getProjectHandle()) ?? null; return cachedRoot ?? undefined; }
function safeSegments(path: string): string[] {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || parts.some(part => !part || part === "." || part === "..")) throw new Error(`Unsafe project path: ${path}`);
  return parts;
}
async function requireRoot(mode: "read" | "readwrite" = "readwrite"): Promise<FileSystemDirectoryHandle> {
  const root = await loadRoot();
  if (!root) throw new Error("Choose a project folder in Settings before using file tools.");
  if (mode === "readwrite" && await getValue<boolean>("project-readonly")) throw new Error("The approved project folder is configured as read-only.");
  const permission = await (root as PermissionHandle).queryPermission({ mode });
  if (permission !== "granted") throw new Error("Project folder permission is not currently granted. Re-select the folder in Settings to grant access.");
  return root;
}
async function parentAndName(path: string, createParents = false, mode: "read" | "readwrite" = "readwrite"): Promise<{ parent: FileSystemDirectoryHandle; name: string }> {
  const parts = safeSegments(path); const name = parts.pop()!; let parent = await requireRoot(mode);
  for (const segment of parts) parent = await parent.getDirectoryHandle(segment, { create: createParents });
  return { parent, name };
}
export async function chooseProjectDirectory(): Promise<string> {
  if (!("showDirectoryPicker" in window)) throw new Error("This Chrome version does not support the File System Access API.");
  const pickerWindow = window as Window & { showDirectoryPicker(options?: { mode?: "read" | "readwrite" }): Promise<FileSystemDirectoryHandle> };
  const handle = await pickerWindow.showDirectoryPicker({ mode: "readwrite" });
  cachedRoot = handle;
  const permission = await (handle as PermissionHandle).requestPermission({ mode: "readwrite" });
  await saveProjectHandle(handle);
  if (permission !== "granted") throw new Error("Folder selected. Grant read/write permission to enable file tools.");
  return handle.name;
}
export async function requestProjectPermission(): Promise<ProjectPermission> {
  let root = cachedRoot;
  if (!root) { root = (await getProjectHandle()) ?? null; cachedRoot = root; }
  if (!root) return "missing";
  if (cachedReadOnly === null) cachedReadOnly = (await getValue<boolean>("project-readonly")) ?? false;
  const mode = cachedReadOnly ? "read" : "readwrite";
  return (root as PermissionHandle).requestPermission({ mode });
}
export async function projectPermission(): Promise<ProjectPermission> {
  const root = await loadRoot();
  if (!root) return "missing";
  cachedReadOnly = (await getValue<boolean>("project-readonly")) ?? false;
  const mode = cachedReadOnly ? "read" : "readwrite";
  return (root as PermissionHandle).queryPermission({ mode });
}
export async function setProjectReadOnly(readOnly: boolean): Promise<void> {
  cachedReadOnly = readOnly;
  await setValue("project-readonly", readOnly);
}
export async function projectName(): Promise<string | null> { return getProjectName(); }
export async function listProjectFiles(maxEntries = 1000, maxDepth = 8, startPath = ""): Promise<FileEntry[]> {
  let root = await requireRoot("read"); const result: FileEntry[] = [];
  const prefix = startPath ? safeSegments(startPath).join("/") : "";
  if (prefix) for (const segment of prefix.split("/")) root = await root.getDirectoryHandle(segment);
  async function walk(dir: FileSystemDirectoryHandle, prefix: string, depth: number): Promise<void> {
    if (depth > maxDepth || result.length >= maxEntries) return;
    const entries = (dir as FileSystemDirectoryHandle & { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
    for await (const [name, handle] of entries) {
      if ([".git", "node_modules", "dist", "coverage", ".vite", ".DS_Store"].includes(name)) continue;
      const path = prefix ? `${prefix}/${name}` : name;
      if (handle.kind === "directory") { result.push({ path, kind: "directory" }); await walk(handle as FileSystemDirectoryHandle, path, depth + 1); }
      else { const file = await (handle as FileSystemFileHandle).getFile(); result.push({ path, kind: "file", size: file.size }); }
      if (result.length >= maxEntries) return;
    }
  }
  await walk(root, prefix, 0);
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
export async function readTextFile(path: string): Promise<string> {
  const { parent, name } = await parentAndName(path, false, "read"); const handle = await parent.getFileHandle(name); const file = await handle.getFile();
  if (file.size > 2 * 1024 * 1024) throw new Error("File is larger than the 2 MiB text-tool limit.");
  const text = await file.text();
  if (text.includes("\u0000")) throw new Error("Binary files cannot be read as text.");
  return text;
}
export async function readFileBytes(path: string): Promise<Uint8Array> {
  const { parent, name } = await parentAndName(path, false, "read");
  const file = await (await parent.getFileHandle(name)).getFile();
  if (file.size > 100 * 1024 * 1024) throw new Error("File is larger than the 100 MiB binary read limit.");
  return new Uint8Array(await file.arrayBuffer());
}
export async function writeFileBytes(path: string, bytes: Uint8Array): Promise<void> {
  if (bytes.byteLength > 100 * 1024 * 1024) throw new Error("File is larger than the 100 MiB binary write limit.");
  const parts = safeSegments(path); const name = parts.pop()!; let parent = await requireRoot("readwrite");
  for (const segment of parts) parent = await parent.getDirectoryHandle(segment, { create: true });
  const handle = await parent.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  try { await writable.write(bytes.slice().buffer); await writable.close(); }
  catch (error) { await writable.abort().catch(() => undefined); throw error; }
}
export async function writeTextFile(path: string, content: string): Promise<void> {
  if (new TextEncoder().encode(content).byteLength > 2 * 1024 * 1024) throw new Error("File is larger than the 2 MiB write limit.");
  const parts = safeSegments(path); const name = parts.pop()!; let parent = await requireRoot("readwrite");
  for (const segment of parts) parent = await parent.getDirectoryHandle(segment, { create: true });
  const handle = await parent.getFileHandle(name, { create: true });
  const writable = await handle.createWritable({ keepExistingData: false });
  try { await writable.write(content); await writable.close(); }
  catch (error) { await writable.abort().catch(() => undefined); throw error; }
}
export async function deleteFile(path: string): Promise<void> {
  const { parent, name } = await parentAndName(path);
  await parent.removeEntry(name);
}
export async function fileExists(path: string): Promise<boolean> {
  try { const { parent, name } = await parentAndName(path, false, "read"); await parent.getFileHandle(name); return true; }
  catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError") return false;
    try { const { parent, name } = await parentAndName(path, false, "read"); await parent.getDirectoryHandle(name); return true; }
    catch (second) { if (second instanceof DOMException && second.name === "NotFoundError") return false; throw second; }
  }
}
