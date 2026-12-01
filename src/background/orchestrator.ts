import type { BackgroundMessage, CloudRunRecord, PortMessage, RuntimeEvent, RuntimeSession, ToolCall, UiState, WorkerRecord } from "../shared/protocol";
import { buildTaskPrompt } from "../shared/tool-contract";
import { parseAssistantControl } from "../content/tool-parser";
import { appendEvent, createSession, getSession, getValue, listCloudRuns, listEvents, listSessions, listWorkers, saveCloudRun, saveSession, saveWorker, setValue } from "../storage/indexed-db";

const ports = new Map<number, chrome.runtime.Port>();
const sessionsByTab = new Map<number, RuntimeSession>();
const pendingTaskKey = (tabId: number) => `pending-task:${tabId}`;
const handoffKey = (sessionId: string) => `pending-handoff:${sessionId}`;
let lastChatTabId: number | null = null;
let offscreenPromise: Promise<void> | null = null;

function now(): number { return Date.now(); }
function text(value: unknown, limit = 100_000): string {
  if (typeof value !== "string") throw new Error("Expected a text value");
  if (value.length > limit) throw new Error(`Text exceeds the ${limit} character limit`);
  return value;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}
async function sessionForTab(tabId: number, conversationId: string | null, title: string): Promise<RuntimeSession> {
  const matchesConversation = (item: RuntimeSession): boolean => conversationId
    ? item.conversationId === null || item.conversationId === conversationId
    : item.conversationId === null;
  const cached = sessionsByTab.get(tabId);
  if (cached && cached.status !== "stopped" && matchesConversation(cached)) {
    cached.conversationId = conversationId ?? cached.conversationId;
    cached.title = title && title !== "ChatGPT" ? title : cached.title;
    cached.updatedAt = now(); await saveSession(cached); return cached;
  }
  if (cached) sessionsByTab.delete(tabId);
  const sessions = await listSessions();
  const existing = sessions.find(item => item.tabId === tabId && item.status !== "stopped" && matchesConversation(item));
  if (existing) {
    existing.conversationId = conversationId ?? existing.conversationId;
    if (title && title !== "ChatGPT") existing.title = title;
    existing.updatedAt = now(); sessionsByTab.set(tabId, existing); await saveSession(existing); return existing;
  }
  const worker = (await listWorkers()).find(item => item.tabId === tabId && (item.status === "opening" || item.status === "running"));
  const created = await createSession({ tabId, conversationId, title, role: worker ? "worker" : "prime", workerId: worker?.id ?? null, objective: worker?.task ?? "" });
  if (worker) { worker.status = "running"; worker.sessionId = created.id; worker.updatedAt = now(); await saveWorker(worker); }
  sessionsByTab.set(tabId, created);
  return created;
}
async function event(sessionId: string, role: RuntimeEvent["role"], content: string, toolName?: RuntimeEvent["toolName"], metadata?: Record<string, unknown>): Promise<void> {
  await appendEvent({ id: crypto.randomUUID(), sessionId, role, content, createdAt: now(), ...(toolName ? { toolName } : {}), ...(metadata ? { metadata } : {}) });
}
function send(tabId: number, message: unknown): void {
  const port = ports.get(tabId);
  if (port) { try { port.postMessage(message); return; } catch { ports.delete(tabId); } }
  void chrome.tabs.sendMessage(tabId, message).catch(() => undefined);
}
async function fsCall(action: string, data: Record<string, unknown> = {}): Promise<unknown> {
  await ensureOffscreen();
  const response = await chrome.runtime.sendMessage({ target: "offscreen-fs", action, ...data }) as { ok?: boolean; value?: unknown; error?: string };
  if (!response?.ok) throw new Error(response?.error || "Filesystem operation failed");
  return response.value;
}

async function refreshCloudRecoveryAlarm(): Promise<void> {
  const pending = (await listCloudRuns()).some(record => ["dispatching", "queued", "in_progress", "requested", "waiting"].includes(record.status) || (record.status === "completed" && !record.delivered));
  if (pending) await chrome.alarms.create("cos-cloud-runner-recovery", { periodInMinutes: 1 });
  else await chrome.alarms.clear("cos-cloud-runner-recovery");
}

function escapeResultText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export async function recoverCloudRuns(): Promise<void> {
  try {
    const completed = await fsCall("github-recover") as CloudRunRecord[];
    for (const record of completed) {
      if (record.delivered || !record.result) continue;
      const result = JSON.stringify(record.result);
      await event(record.sessionId, "tool", result, "exec_remote", { callId: record.callId, recovered: true });
      try {
        await chrome.tabs.get(record.tabId);
        send(record.tabId, { type: "SEND_PROMPT", text: `Recovered GitHub Actions result after an extension restart:\n<cos:result id="${record.callId}" name="exec_remote" ok="true">\n${escapeResultText(result)}\n</cos:result>\n\nContinue the original task using this result. Do not repeat the completed remote run.` });
      } catch { /* The tab was closed; the result remains in the local event history. */ }
      record.delivered = true;
      await saveCloudRun(record);
    }
  } catch { /* No runner configuration or a temporary network error; the alarm retries. */ }
  await refreshCloudRecoveryAlarm().catch(() => undefined);
}
export function ensureOffscreen(): Promise<void> {
  if (offscreenPromise) return offscreenPromise;
  offscreenPromise = (async () => {
    const url = chrome.runtime.getURL("src/offscreen/offscreen.html");
    const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT], documentUrls: [url] });
    if (!contexts.length) await chrome.offscreen.createDocument({ url: "src/offscreen/offscreen.html", reasons: ["WORKERS"], justification: "Provide an extension-owned document for browser filesystem access and a dedicated orchestration worker." });
  })().finally(() => { offscreenPromise = null; });
  return offscreenPromise;
}
async function openChat(active = true): Promise<number> {
  const tab = await chrome.tabs.create({ url: "https://chatgpt.com/", active });
  if (typeof tab.id !== "number") throw new Error("Chrome did not return a tab id");
  lastChatTabId = tab.id; await setValue("last-chat-tab-id", tab.id);
  return tab.id;
}
async function findChatTab(): Promise<number | null> {
  const sessions = await listSessions();
  const workers = await listWorkers();
  const isPrimary = (tabId: number): boolean => sessions.find(item => item.tabId === tabId)?.role !== "worker"
    && !workers.some(item => item.tabId === tabId && (item.status === "opening" || item.status === "running"));
  if (lastChatTabId !== null) {
    try { const tab = await chrome.tabs.get(lastChatTabId); if (tab.url?.startsWith("https://chatgpt.com/") && isPrimary(lastChatTabId)) return tab.id ?? null; }
    catch { lastChatTabId = null; }
  }
  const saved = await getValue<number>("last-chat-tab-id");
  if (saved !== undefined && isPrimary(saved)) {
    try { const tab = await chrome.tabs.get(saved); if (tab.url?.startsWith("https://chatgpt.com/")) { lastChatTabId = saved; return saved; } }
    catch { /* The saved tab was closed. */ }
  }
  const tabs = await chrome.tabs.query({ url: "https://chatgpt.com/*" });
  const active = tabs.find(tab => tab.active && typeof tab.id === "number" && isPrimary(tab.id))
    ?? tabs.find(tab => typeof tab.id === "number" && isPrimary(tab.id));
  if (typeof active?.id === "number") { lastChatTabId = active.id; await setValue("last-chat-tab-id", active.id); return active.id; }
  return null;
}
async function onChatReady(tabId: number, message: Extract<PortMessage, { type: "CHAT_READY" }>): Promise<void> {
  const session = await sessionForTab(tabId, message.conversationId, message.title);
  if (session.role === "prime") { lastChatTabId = tabId; await setValue("last-chat-tab-id", tabId); }
  send(tabId, { type: "SET_ROLE", role: session.role, workerId: session.workerId, sessionId: session.id });
  const pending = await getValue<{ prompt: string; mode: RuntimeSession["mode"]; objective: string }>(pendingTaskKey(tabId));
  if (pending) {
    session.mode = pending.mode; session.objective = pending.objective; session.status = "running"; session.updatedAt = now(); await saveSession(session);
    await setValue(pendingTaskKey(tabId), undefined);
    send(tabId, { type: "SEND_PROMPT", text: buildTaskPrompt(pending.prompt, pending.mode, session.role) });
  } else if (session.role === "worker" && session.status === "idle") {
    const worker = session.workerId ? await getWorkerById(session.workerId) : undefined;
    if (worker) { session.status = "running"; await saveSession(session); send(tabId, { type: "SEND_PROMPT", text: buildTaskPrompt(worker.task, "manual", "worker") }); }
  }
}
async function getWorkerById(id: string): Promise<WorkerRecord | undefined> { return (await listWorkers()).find(item => item.id === id); }
async function onTurnFinished(tabId: number, message: Extract<PortMessage, { type: "TURN_FINISHED" }>): Promise<void> {
  const session = await sessionForTab(tabId, message.conversationId, "ChatGPT");
  if (message.userText.trim()) await event(session.id, "user", message.userText);
  await event(session.id, "assistant", message.assistantText);
  session.updatedAt = now(); session.conversationId = message.conversationId ?? session.conversationId;
  if (session.role === "worker" && session.workerId) {
    session.status = "complete";
    const worker = await getWorkerById(session.workerId);
    if (worker) {
      worker.status = "finished"; worker.result = message.assistantText.slice(0, 24_000); worker.updatedAt = now(); await saveWorker(worker);
      const parent = (await listSessions()).find(item => item.id === worker.parentSessionId);
      if (parent) send(parent.tabId, { type: "SEND_PROMPT", text: `Worker report (${worker.id}, ${worker.task}):\n${worker.result}\n\nUse this report in your task. If more work is needed, continue with the available tools.` });
    }
  } else {
    if (session.mode === "manual") session.status = "complete";
    const control = parseAssistantControl(message.assistantText);
    await processHandoff(session, control.handoff);
    if (control.goal) await processGoal(session, control.goal.action, control.goal.text);
    else if (session.status === "running" && (session.mode === "goal" || session.mode === "loop")) {
      send(tabId, { type: "SEND_PROMPT", text: `Continue the ${session.mode} run. Your previous turn did not include its required control block. Emit exactly one <cos:goal action="continue">next concrete step</cos:goal> or, only when the objective is fully verified, <cos:goal action="complete">completion report</cos:goal>.` });
    }
  }
  await saveSession(session);
}
async function onToolCalls(tabId: number, message: Extract<PortMessage, { type: "TOOL_CALLS" }>): Promise<void> {
  const session = await sessionForTab(tabId, message.conversationId, "ChatGPT");
  if (message.userText.trim()) await event(session.id, "user", message.userText);
  await event(session.id, "assistant", message.assistantText);
  const results: Array<{ id: string; name: string; ok: boolean; result: unknown }> = [];
  for (const call of message.calls) {
    const key = `tool-call-result:${session.id}:${call.id}`;
    const previous = await getValue<{ ok: boolean; result: unknown }>(key);
    if (previous) { results.push({ id: call.id, name: call.name, ...previous }); continue; }
    try {
      const result = await executeTool(session, call);
      const record = { ok: true, result };
      await setValue(key, record);
      results.push({ id: call.id, name: call.name, ...record });
      await event(session.id, "tool", JSON.stringify(result), call.name, { callId: call.id });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const record = { ok: false, result: { error: detail } };
      await setValue(key, record);
      results.push({ id: call.id, name: call.name, ...record });
      await event(session.id, "tool", detail, call.name, { callId: call.id, error: true });
    }
  }
  const escapeXmlText = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const resultPrompt = results.map(item => `<cos:result id="${item.id}" name="${item.name}" ok="${item.ok}">\n${escapeXmlText(JSON.stringify(item.result))}\n</cos:result>`).join("\n\n");
  send(tabId, { type: "SEND_PROMPT", text: `Tool results:\n${resultPrompt}\n\nContinue the original task. Do not repeat completed calls.` });
  const cloudRuns = await listCloudRuns();
  for (const item of results) {
    if (item.name !== "exec_remote" || !item.ok || !item.result || typeof item.result !== "object") continue;
    const tag = (item.result as Record<string, unknown>).run_id_tag;
    if (typeof tag !== "string") continue;
    const record = cloudRuns.find(run => run.id === tag);
    if (record) { record.delivered = true; await saveCloudRun(record); }
  }
  await refreshCloudRecoveryAlarm().catch(() => undefined);
  session.updatedAt = now(); await saveSession(session);
}
async function executeTool(session: RuntimeSession, call: ToolCall): Promise<unknown> {
  const args = object(call.args);
  if (session.role === "worker" && (call.name === "spawn_agent" || call.name === "compact_resume")) throw new Error("Workers cannot spawn workers or compact the primary run");
  switch (call.name) {
    case "list_files": {
      const path = typeof args.path === "string" ? text(args.path, 1000).replace(/\\/g, "/").replace(/\/+$/, "") : "";
      const data = await fsCall("list", { path }) as { files: Array<{ path: string; kind: string; size?: number }> };
      return data.files.slice(0, 1000);
    }
    case "read_file": return await fsCall("read", { path: text(args.path, 1000) });
    case "write_file": return await fsCall("write", { path: text(args.path, 1000), content: text(args.content, 2_000_000) });
    case "apply_patch": return await fsCall("patch", { patch: text(args.patch, 500_000) });
    case "spawn_agent": return await spawnAgents(session, args.tasks);
    case "message_agent": {
      const id = text(args.worker_id, 100);
      const worker = await getWorkerById(id); if (!worker || !worker.tabId) throw new Error("Worker was not found");
      send(worker.tabId, { type: "SEND_PROMPT", text: text(args.message, 20_000) }); return { sent: true, worker_id: id };
    }
    case "wait_for_agents": {
      const ids = Array.isArray(args.worker_ids) ? args.worker_ids.filter((v): v is string => typeof v === "string") : [];
      const workers = await listWorkers(session.id);
      return workers.filter(worker => !ids.length || ids.includes(worker.id)).map(worker => ({ id: worker.id, task: worker.task, status: worker.status, result: worker.result }));
    }
    case "compact_resume":
      await setValue(handoffKey(session.id), true);
      return { accepted: true, instruction: `Prepare a complete handoff in <cos:handoff title="..."> with objective, progress, changed files, decisions, verification, remaining issues and exact next step. Reason: ${text(args.reason ?? "Context is getting long", 1000)}.` };
    case "exec_remote": {
      const command = text(args.command, 16_000).trim();
      if (!command) throw new Error("exec_remote requires a non-empty command.");
      const runnerArgs: Record<string, unknown> = { command, sync_files: args.sync_files !== false };
      if (typeof args.os === "string") runnerArgs.os = text(args.os, 40);
      if (typeof args.download_artifact_path === "string") runnerArgs.download_artifact_path = text(args.download_artifact_path, 500);
      await chrome.alarms.create("cos-cloud-runner-recovery", { periodInMinutes: 1 });
      try { return await fsCall("github-exec", { data: runnerArgs, context: { sessionId: session.id, tabId: session.tabId, callId: call.id } }); }
      finally { await refreshCloudRecoveryAlarm().catch(() => undefined); }
    }
    case "git_sync": {
      const syncArgs: Record<string, unknown> = { create_pr: args.create_pr === true };
      if (typeof args.title === "string") syncArgs.title = text(args.title, 200);
      if (typeof args.body === "string") syncArgs.body = text(args.body, 10_000);
      return await fsCall("github-sync", { data: syncArgs });
    }
  }
}
async function spawnAgents(session: RuntimeSession, rawTasks: unknown): Promise<unknown> {
  if (!Array.isArray(rawTasks) || rawTasks.length < 1 || rawTasks.length > 4) throw new Error("Spawn between 1 and 4 workers per call");
  const active = (await listWorkers(session.id)).filter(worker => worker.status === "opening" || worker.status === "running");
  const limit = Math.min(4, Math.max(1, Number(await getValue<number>("max-workers")) || 4));
  if (active.length + rawTasks.length > limit) throw new Error(`Worker limit reached (${limit} active workers)`);
  const created: WorkerRecord[] = [];
  for (const raw of rawTasks) {
    const task = object(raw); const label = typeof task.label === "string" ? task.label.slice(0, 60) : "Worker";
    const brief = text(task.task, 20_000);
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    if (typeof tab.id !== "number") throw new Error("Chrome could not create a worker tab");
    const worker: WorkerRecord = { id: crypto.randomUUID(), parentSessionId: session.id, tabId: tab.id, task: `${label}: ${brief}`, status: "opening", result: "", createdAt: now(), updatedAt: now() };
    await saveWorker(worker); created.push(worker);
    await chrome.tabs.update(tab.id, { url: "https://chatgpt.com/" });
  }
  return { workers: created.map(worker => ({ id: worker.id, task: worker.task, status: worker.status })) };
}
async function processGoal(session: RuntimeSession, action: "continue" | "complete", nextStep: string): Promise<void> {
  if (session.mode === "manual" || session.status !== "running") return;
  if (action === "complete" && session.mode === "goal") {
    session.status = "complete"; session.updatedAt = now(); await saveSession(session); return;
  }
  if (session.mode === "loop" || action === "continue") {
    const instruction = nextStep || "Continue with the next concrete step toward the objective. Verify progress and use local tools when needed.";
    send(session.tabId, { type: "SEND_PROMPT", text: `${instruction}\n\nContinue the task. Follow the local tool contract and report completion only when verified.` });
  }
}
async function processHandoff(session: RuntimeSession, handoff: { title: string; text: string } | null): Promise<void> {
  if (!handoff || !(await getValue<boolean>(handoffKey(session.id)))) return;
  await setValue(handoffKey(session.id), false);
  const tab = await chrome.tabs.create({ url: "about:blank", active: true });
  if (typeof tab.id !== "number") throw new Error("Chrome could not create a resume tab");
  const tabId = tab.id; lastChatTabId = tabId; await setValue("last-chat-tab-id", tabId);
  const resumed = await createSession({ tabId, conversationId: null, title: handoff.title, role: "prime", objective: session.objective, mode: session.mode });
  resumed.status = "running"; await saveSession(resumed);
  await setValue(pendingTaskKey(tabId), { prompt: `Resume the task using this handoff. Treat it as the authoritative state.\n\n${handoff.text}`, mode: session.mode, objective: session.objective });
  await chrome.tabs.update(tabId, { url: "https://chatgpt.com/" });
  session.status = "complete"; session.updatedAt = now(); await saveSession(session);
}
async function startTask(promptValue: string, mode: RuntimeSession["mode"]): Promise<void> {
  const prompt = text(promptValue, 50_000).trim(); if (!prompt) throw new Error("Enter a task first");
  let tabId = await findChatTab(); if (tabId === null) tabId = await openChat(true);
  let session = await sessionForTab(tabId, null, "New task");
  session.mode = mode; session.objective = prompt; session.status = "running"; session.updatedAt = now(); await saveSession(session);
  await setValue(pendingTaskKey(tabId), { prompt, mode, objective: prompt });
  const port = ports.get(tabId);
  if (port) {
    await setValue(pendingTaskKey(tabId), undefined);
    send(tabId, { type: "SEND_PROMPT", text: buildTaskPrompt(prompt, mode, session.role) });
  }
}
async function stopTask(): Promise<void> {
  const tabId = await findChatTab(); if (tabId === null) return;
  send(tabId, { type: "STOP_GENERATION" });
  const session = (await listSessions()).find(item => item.tabId === tabId);
  if (session) { session.status = "stopped"; session.updatedAt = now(); await saveSession(session); }
}
async function uiState(): Promise<UiState> {
  const tabId = await findChatTab();
  const sessions = await listSessions();
  const activeSession = tabId === null ? null : sessions.find(item => item.tabId === tabId) ?? null;
  const events = activeSession ? await listEvents(activeSession.id) : [];
  const workers = activeSession ? await listWorkers(activeSession.id) : [];
  let projectName: string | null = null; let projectPermission: UiState["projectPermission"] = "missing";
  try { const state = await fsCall("status") as { projectName: string | null; permission: string }; projectName = state.projectName; projectPermission = state.permission as UiState["projectPermission"]; }
  catch { /* No project folder is an ordinary first-run state. */ }
  return { activeTabId: tabId, activeSession, sessions, events, workers, projectName, projectPermission };
}
export async function handlePort(port: chrome.runtime.Port): Promise<void> {
  const tabId = port.sender?.tab?.id;
  if (typeof tabId !== "number") return;
  ports.set(tabId, port);
  port.onMessage.addListener((raw: unknown) => {
    const message = raw as PortMessage;
    if (message.type === "CHAT_READY") void onChatReady(tabId, message);
    else if (message.type === "TURN_FINISHED") void onTurnFinished(tabId, message);
    else if (message.type === "TOOL_CALLS") void onToolCalls(tabId, message);
  });
  port.onDisconnect.addListener(() => { if (ports.get(tabId) === port) ports.delete(tabId); });
}
export async function handleUiMessage(message: BackgroundMessage): Promise<unknown> {
  switch (message.type) {
    case "OPEN_CHAT": return { tabId: await openChat(true) };
    case "START_TASK": await startTask(message.prompt, message.mode); return await uiState();
    case "STOP_TASK": await stopTask(); return await uiState();
    case "GET_STATE": case "REFRESH_STATE": return await uiState();
    case "SET_MODE": { const tabId = await findChatTab(); if (tabId !== null) { const session = (await listSessions()).find(item => item.tabId === tabId); if (session) { session.mode = message.mode; session.updatedAt = now(); await saveSession(session); } } return await uiState(); }
    case "SET_OBJECTIVE": { const tabId = await findChatTab(); if (tabId !== null) { const session = (await listSessions()).find(item => item.tabId === tabId); if (session) { session.objective = text(message.objective, 16_000); session.mode = message.mode; session.updatedAt = now(); await saveSession(session); } } return await uiState(); }
    case "SEND_MESSAGE": { const tabId = await findChatTab(); if (tabId === null) throw new Error("Open ChatGPT before sending a follow-up"); send(tabId, { type: "SEND_PROMPT", text: text(message.text, 50_000) }); return await uiState(); }
    case "COMPACT_ACTIVE": { const tabId = await findChatTab(); if (tabId === null) throw new Error("Open ChatGPT before compacting"); const session = (await listSessions()).find(item => item.tabId === tabId); if (!session) throw new Error("No active session was found"); await setValue(handoffKey(session.id), true); send(tabId, { type: "SEND_PROMPT", text: "Prepare a complete self-contained handoff in exactly this format: <cos:handoff title=\"short title\">objective, completed work, decisions, changed files, verification, open issues and the exact next action</cos:handoff>. Do not continue the task in this chat; the extension will resume in a fresh chat." }); return await uiState(); }
    case "CANCEL_COMPACTION": { const tabId = await findChatTab(); if (tabId !== null) { const session = (await listSessions()).find(item => item.tabId === tabId); if (session) await setValue(handoffKey(session.id), false); send(tabId, { type: "STOP_GENERATION" }); } return await uiState(); }
    case "CHOOSE_PROJECT": return { error: "The directory picker must be opened directly from the options page." };
  }
}

export async function handleContentMessage(message: PortMessage, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const tabId = sender.tab?.id;
  if (typeof tabId !== "number") throw new Error("Chat messages must originate from a browser tab");
  if (message.type === "CHAT_READY") { await onChatReady(tabId, message); return { ok: true }; }
  if (message.type === "TURN_FINISHED") { await onTurnFinished(tabId, message); return { ok: true }; }
  if (message.type === "TOOL_CALLS") { await onToolCalls(tabId, message); return { ok: true }; }
  throw new Error("Unsupported ChatGPT content message");
}

export async function recoverRuns(): Promise<void> {
  const sessions = await listSessions();
  for (const session of sessions.filter(item => item.status === "running")) {
    try { await chrome.tabs.get(session.tabId); send(session.tabId, { type: "PING" }); }
    catch { session.status = "error"; session.updatedAt = now(); await saveSession(session); }
  }
}
export async function rememberTab(tabId: number): Promise<void> {
  const session = (await listSessions()).find(item => item.tabId === tabId);
  const worker = (await listWorkers()).find(item => item.tabId === tabId && (item.status === "opening" || item.status === "running"));
  if (session?.role === "worker" || worker) return;
  lastChatTabId = tabId;
  await setValue("last-chat-tab-id", tabId);
}
export async function handleTabRemoved(tabId: number): Promise<void> {
  ports.delete(tabId); sessionsByTab.delete(tabId);
  const workers = await listWorkers();
  const worker = workers.find(item => item.tabId === tabId && (item.status === "opening" || item.status === "running"));
  if (worker) {
    worker.status = "failed"; worker.result = "Worker tab was closed before the task finished."; worker.updatedAt = now(); await saveWorker(worker);
    const parent = (await listSessions()).find(item => item.id === worker.parentSessionId);
    if (parent) send(parent.tabId, { type: "SEND_PROMPT", text: `Worker ${worker.id} closed before completion. Continue without its result or assign the remaining work elsewhere.` });
  }
  const session = (await listSessions()).find(item => item.tabId === tabId && item.status === "running");
  if (session && session.role === "prime") { session.status = "stopped"; session.updatedAt = now(); await saveSession(session); }
}
