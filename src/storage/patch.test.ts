import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ files: new Map<string, string>() }));
vi.mock("./fs-access", () => ({
  fileExists: async (path: string) => state.files.has(path),
  readTextFile: async (path: string) => { const value = state.files.get(path); if (value === undefined) throw new Error("missing"); return value; },
  writeTextFile: async (path: string, content: string) => { state.files.set(path, content); },
  deleteFile: async (path: string) => { state.files.delete(path); }
}));
import { applyPatch, parsePatch } from "./patch";

describe("browser patch harness", () => {
  beforeEach(() => state.files.clear());
  it("adds a new file", async () => {
    const patch = "*** Begin Patch\n*** Add File: docs/notes.txt\n+first line\n+second line\n*** End Patch";
    expect(await applyPatch(patch)).toEqual({ added: ["docs/notes.txt"], modified: [], deleted: [] });
    expect(state.files.get("docs/notes.txt")).toBe("first line\nsecond line\n");
  });
  it("updates an exact hunk while preserving unrelated lines", async () => {
    state.files.set("src/a.ts", "before\nold value\nafter\n");
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n old value\n+new value\n*** End Patch";
    await applyPatch(patch);
    expect(state.files.get("src/a.ts")).toBe("before\nold value\nnew value\nafter\n");
  });
  it("rejects parent traversal before touching files", () => {
    expect(() => parsePatch("*** Begin Patch\n*** Add File: ../outside.txt\n+no\n*** End Patch")).toThrow(/Unsafe project path/);
  });
  it("rejects duplicate operations on the same path", async () => {
    const patch = "*** Begin Patch\n*** Add File: same.txt\n+one\n*** Add File: same.txt\n+two\n*** End Patch";
    await expect(applyPatch(patch)).rejects.toThrow(/multiple operations/);
    expect(state.files.has("same.txt")).toBe(false);
  });
  it("deletes an existing file", async () => {
    state.files.set("remove.txt", "old\n");
    await applyPatch("*** Begin Patch\n*** Delete File: remove.txt\n*** End Patch");
    expect(state.files.has("remove.txt")).toBe(false);
  });
});
