interface FsRequest { id: string; action: string; path?: string; content?: string; patch?: string; data?: unknown; context?: unknown; }
interface FsResponse { id: string; ok: boolean; value?: unknown; error?: string; }
const worker = new Worker(new URL("./filesystem-worker.ts", import.meta.url), { type: "module" });
const pending = new Map<string, (response: { ok: boolean; value?: unknown; error?: string }) => void>();
worker.onmessage = (event: MessageEvent<FsResponse>) => {
  const resolve = pending.get(event.data.id);
  if (!resolve) return;
  pending.delete(event.data.id);
  resolve({ ok: event.data.ok, value: event.data.value, error: event.data.error });
};
worker.onerror = event => {
  for (const resolve of pending.values()) resolve({ ok: false, error: event.message || "Filesystem worker failed" });
  pending.clear();
};
chrome.runtime.onMessage.addListener((message: FsRequest & { target?: string }, _sender, sendResponse) => {
  if (message.target !== "offscreen-fs") return;
  const id = crypto.randomUUID();
  pending.set(id, sendResponse);
  worker.postMessage({ id, action: message.action, path: message.path, content: message.content, patch: message.patch, data: message.data, context: message.context });
  return true;
});
