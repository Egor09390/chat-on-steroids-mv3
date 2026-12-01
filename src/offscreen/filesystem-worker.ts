import { applyPatch } from "../storage/patch";
import { deleteFile, fileExists, listProjectFiles, projectName, projectPermission, readTextFile, writeTextFile } from "../storage/fs-access";

interface Request { id: string; action: string; path?: string; content?: string; patch?: string; }
self.onmessage = (event: MessageEvent<Request>) => {
  const request = event.data;
  void (async () => {
    switch (request.action) {
      case "list": return { project: await projectName(), files: await listProjectFiles(1000, 8, request.path ?? "") };
      case "read": return { content: await readTextFile(request.path ?? "") };
      case "write": await writeTextFile(request.path ?? "", request.content ?? ""); return { ok: true };
      case "delete": await deleteFile(request.path ?? ""); return { ok: true };
      case "exists": return { exists: await fileExists(request.path ?? "") };
      case "status": {
        const { getProjectHandle } = await import("../storage/indexed-db");
        const root = await getProjectHandle();
        if (!root) return { projectName: null, permission: "missing" };
        return { projectName: root.name, permission: await projectPermission() };
      }
      case "patch": return await applyPatch(request.patch ?? "");
      default: throw new Error("Unknown filesystem operation");
    }
  })().then(value => self.postMessage({ id: request.id, ok: true, value }))
    .catch(error => self.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : String(error) }));
};
