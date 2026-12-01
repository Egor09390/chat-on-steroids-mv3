import type { RuntimeEvent, RuntimeSession, WorkerRecord, RunMode, CloudRunRecord } from "../shared/protocol";

const DB_NAME = "cos-mv3-state";
const DB_VERSION = 2;
type KVRecord = { key: string; value: unknown };
let opening: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (opening) return opening;
  opening = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("sessions")) db.createObjectStore("sessions", { keyPath: "id" });
      if (!db.objectStoreNames.contains("events")) {
        const store = db.createObjectStore("events", { keyPath: "id" });
        store.createIndex("by-session-time", ["sessionId", "createdAt"], { unique: false });
      }
      if (!db.objectStoreNames.contains("workers")) {
        const store = db.createObjectStore("workers", { keyPath: "id" });
        store.createIndex("by-parent", "parentSessionId", { unique: false });
      }
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "key" });
      if (!db.objectStoreNames.contains("cloud-runs")) db.createObjectStore("cloud-runs", { keyPath: "id" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); opening = null; };
      resolve(db);
    };
    request.onerror = () => { opening = null; reject(request.error ?? new Error("IndexedDB could not be opened")); };
    request.onblocked = () => reject(new Error("Close older extension pages to upgrade local storage"));
  });
  return opening;
}
function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}
async function store<T>(name: string, mode: IDBTransactionMode, action: (objectStore: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  const tx = db.transaction(name, mode);
  const value = await requestValue(action(tx.objectStore(name)));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
  return value;
}
export async function saveSession(session: RuntimeSession): Promise<void> { await store("sessions", "readwrite", s => s.put(session)); }
export async function getSession(id: string): Promise<RuntimeSession | undefined> { return store("sessions", "readonly", s => s.get(id)); }
export async function listSessions(): Promise<RuntimeSession[]> {
  const rows = await store("sessions", "readonly", s => s.getAll()) as RuntimeSession[];
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}
export async function createSession(input: { tabId: number; conversationId: string | null; title: string; role?: "prime" | "worker"; workerId?: string | null; objective?: string; mode?: RunMode }): Promise<RuntimeSession> {
  const now = Date.now();
  const session: RuntimeSession = { id: crypto.randomUUID(), tabId: input.tabId, conversationId: input.conversationId, title: input.title || "New chat", role: input.role ?? "prime", workerId: input.workerId ?? null, mode: input.mode ?? "manual", status: "idle", objective: input.objective ?? "", createdAt: now, updatedAt: now };
  await saveSession(session);
  return session;
}
export async function appendEvent(event: RuntimeEvent): Promise<void> { await store("events", "readwrite", s => s.put(event)); }
export async function listEvents(sessionId: string): Promise<RuntimeEvent[]> {
  const db = await openDb();
  const tx = db.transaction("events", "readonly");
  const rows = await requestValue(tx.objectStore("events").index("by-session-time").getAll(IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]))) as RuntimeEvent[];
  return rows.sort((a, b) => a.createdAt - b.createdAt);
}
export async function saveWorker(worker: WorkerRecord): Promise<void> { await store("workers", "readwrite", s => s.put(worker)); }
export async function getWorker(id: string): Promise<WorkerRecord | undefined> { return store("workers", "readonly", s => s.get(id)); }
export async function listWorkers(parentSessionId?: string): Promise<WorkerRecord[]> {
  const db = await openDb(); const tx = db.transaction("workers", "readonly");
  const rows = parentSessionId ? await requestValue(tx.objectStore("workers").index("by-parent").getAll(parentSessionId)) : await requestValue(tx.objectStore("workers").getAll());
  return (rows as WorkerRecord[]).sort((a, b) => a.createdAt - b.createdAt);
}
export async function setValue<T>(key: string, value: T): Promise<void> { await store("kv", "readwrite", s => s.put({ key, value } satisfies KVRecord)); }
export async function getValue<T>(key: string): Promise<T | undefined> { const row = await store("kv", "readonly", s => s.get(key)) as KVRecord | undefined; return row?.value as T | undefined; }
export async function saveProjectHandle(handle: FileSystemDirectoryHandle): Promise<void> { await setValue("project-directory", handle); await setValue("project-name", handle.name); }
export async function getProjectHandle(): Promise<FileSystemDirectoryHandle | undefined> { return getValue<FileSystemDirectoryHandle>("project-directory"); }
export async function getProjectName(): Promise<string | null> { return (await getValue<string>("project-name")) ?? null; }

export async function saveCloudRun(record: CloudRunRecord): Promise<void> { await store("cloud-runs", "readwrite", s => s.put(record)); }
export async function getCloudRun(id: string): Promise<CloudRunRecord | undefined> { return store("cloud-runs", "readonly", s => s.get(id)); }
export async function listCloudRuns(): Promise<CloudRunRecord[]> {
  const rows = await store("cloud-runs", "readonly", s => s.getAll()) as CloudRunRecord[];
  return rows.sort((a, b) => b.createdAt - a.createdAt);
}
