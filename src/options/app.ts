import "./mv3.css";
import type { BackgroundMessage, RunMode, RuntimeEvent, RuntimeSession, UiState, WorkerRecord } from "../shared/protocol";
import { chooseProjectDirectory, projectName, projectPermission, listProjectFiles, requestProjectPermission, setProjectReadOnly } from "../storage/fs-access";
import { getValue, listEvents, listSessions, setValue } from "../storage/indexed-db";
import { checkAndInitGitHubWorkflow, getGitHubRunnerSettingsSummary, removeGitHubRunnerToken, saveGitHubRunnerSettings } from "../storage/github-runner";

let selectedMode: RunMode = "manual";
let currentState: UiState | null = null;
const $ = <T extends HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const $$ = <T extends HTMLElement>(selector: string): T[] => Array.from(document.querySelectorAll<T>(selector));
async function message<T = unknown>(payload: BackgroundMessage): Promise<T> {
  const result = await chrome.runtime.sendMessage(payload) as T & { error?: string };
  if (result && typeof result === "object" && "error" in result && result.error) throw new Error(result.error);
  return result;
}
function notify(text: string, error = false): void {
  const status = $("#chatState");
  if (status) { status.textContent = text; status.classList.toggle("is-error", error); }
  const projectStatus = $("#projectFolderPermission");
  if (error && projectStatus) projectStatus.textContent = text;
}
function showTab(tab: string): void {
  const app = $(".app");
  const chatMode = tab === "chat" || tab.startsWith("agents-");
  if (app) app.dataset.screen = chatMode ? "chat" : "settings";
  const nav = $("#tabs"); if (nav) nav.hidden = tab === "chat";
  $$("[data-tab]").forEach(button => button.classList.toggle("is-sel", button.dataset.tab === tab));
  $$("[data-panel]").forEach(panel => panel.classList.toggle("is-active", panel.dataset.panel === (chatMode ? "chat" : tab)));
  const back = $("#backToChat"); if (back) back.hidden = tab === "chat";
  const title = $("#chatTitle");
  if (tab.startsWith("agents-")) {
    const page = tab.slice("agents-".length);
    $$("[data-view]").forEach(view => { view.hidden = view.dataset.view !== "settings"; });
    const settings = $('[data-view="settings"]'); if (settings) settings.hidden = false;
    const settingsContent = $('[data-view="settings"]'); if (settingsContent) settingsContent.setAttribute("data-agents-current", page);
    $$("[data-agents-page]").forEach(node => { (node as HTMLElement).hidden = node.getAttribute("data-agents-page") !== page; });
    if (title) title.textContent = page === "goal" ? "Goal & Loop" : page === "workers" ? "Workers" : page === "models" ? "Models" : "Tools & access";
  } else if (tab === "chat") {
    $$("[data-view]").forEach(view => { view.hidden = view.dataset.view !== "timeline"; });
    if (title) title.textContent = currentState?.activeSession?.title || "New chat";
  }
}
function modeFromUi(): RunMode { return selectedMode; }
function setMode(mode: RunMode): void {
  selectedMode = mode;
  const select = $("#chatAutomation") as HTMLSelectElement | null; if (select) select.value = mode === "manual" ? "off" : mode;
  const label = $("#composerModeLabel"); if (label) label.textContent = mode === "manual" ? "Normal" : mode === "goal" ? "Goal" : "Loop";
  const objectiveMode = $("#sessionObjectiveMode") as HTMLSelectElement | null; if (objectiveMode && mode !== "manual") objectiveMode.value = mode;
  const icon = $("#composerModeIcon"); if (icon) icon.className = `ico ph ${mode === "manual" ? "ph-chat-circle" : mode === "goal" ? "ph-target" : "ph-arrows-clockwise"}`;
  $$('[data-mode]').forEach(button => { button.setAttribute("aria-checked", String(button.getAttribute("data-mode") === (mode === "manual" ? "off" : mode))); });
  void message({ type: "SET_MODE", mode }).catch(() => undefined);
}
function createLauncher(): void {
  const timeline = $("#timeline"); if (!timeline || $("#cosLauncher")) return;
  const panel = document.createElement("section"); panel.id = "cosLauncher"; panel.className = "cos-launcher settings-surface pane";
  panel.innerHTML = `<div class="cos-launcher-head"><div><h2>ChatGPT session</h2><p>Open a standard chat, then send a task from this original interface.</p></div><button class="btn" id="cosOpenChat" type="button">Open ChatGPT</button></div><div class="cos-launcher-meta"><span id="cosConnectionState">Waiting for ChatGPT</span><span id="cosProjectBadge">No project folder</span></div><div class="cos-launcher-help">Goal continues until completion. Loop continues until stopped. Local file tools become available after choosing a project folder.</div>`;
  timeline.before(panel);
}
function safeText(parent: HTMLElement, value: string): void { parent.textContent = value; }
function renderEvents(events: RuntimeEvent[]): void {
  const timeline = $("#timeline"); const empty = $("#timelineEmpty"); if (!timeline) return;
  timeline.replaceChildren();
  if (!events.length) { if (empty) empty.hidden = false; return; }
  if (empty) empty.hidden = true;
  for (const event of events.slice(-250)) {
    const article = document.createElement("article"); article.className = `cos-event cos-event-${event.role}`;
    const header = document.createElement("header"); header.className = "cos-event-head";
    const role = document.createElement("strong"); role.textContent = event.role === "user" ? "You" : event.role === "assistant" ? "ChatGPT" : event.role === "tool" ? `Tool${event.toolName ? ` · ${event.toolName}` : ""}` : "System";
    const time = document.createElement("time"); time.dateTime = new Date(event.createdAt).toISOString(); time.textContent = new Date(event.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    header.append(role, time); const body = document.createElement("div"); body.className = "cos-event-body"; safeText(body, event.content); article.append(header, body); timeline.append(article);
  }
  timeline.scrollTop = timeline.scrollHeight;
}
function renderSessions(sessions: RuntimeSession[], activeId?: string): void {
  const list = $("#chatList"); if (!list) return; list.replaceChildren();
  for (const session of sessions.filter(item => item.role === "prime").slice(0, 60)) {
    const button = document.createElement("button"); button.type = "button"; button.className = `cos-session-row${session.id === activeId ? " is-active" : ""}`;
    const name = document.createElement("span"); name.textContent = session.title || session.objective.slice(0, 50) || "Chat";
    const meta = document.createElement("small"); meta.textContent = `${session.mode === "goal" ? "Goal" : session.mode === "loop" ? "Loop" : "Chat"} · ${session.status}`;
    button.append(name, meta); button.addEventListener("click", () => { void chrome.tabs.update(session.tabId, { active: true }).catch(() => notify("This ChatGPT tab is no longer open", true)); }); list.append(button);
  }
  const empty = $("#sessionsEmpty"); if (empty) empty.hidden = sessions.some(item => item.role === "prime");
}
function renderWorkers(workers: WorkerRecord[]): void {
  const list = $("#swarmList"); if (!list) return; list.replaceChildren();
  for (const worker of workers) {
    const row = document.createElement("div"); row.className = "cos-worker-row";
    const name = document.createElement("strong"); name.textContent = worker.task;
    const state = document.createElement("span"); state.textContent = worker.status;
    const result = document.createElement("p"); result.textContent = worker.result.slice(0, 1200);
    row.append(name, state, result); list.append(row);
  }
}
async function renderProject(): Promise<void> {
  const name = await projectName(); const permission = await projectPermission(); const readOnly = (await getValue<boolean>("project-readonly")) ?? false;
  const label = $("#projectFolderName"); if (label) label.textContent = name || "No folder selected";
  const status = $("#projectFolderPermission"); if (status) status.textContent = permission === "granted" ? (readOnly ? "Read-only access granted." : "Read and write access granted.") : permission === "missing" ? "Choose a folder to enable local file tools." : `Permission status: ${permission}. Grant access to use file tools.`;
  const grant = $("#grantProjectPermission") as HTMLButtonElement | null; if (grant) grant.disabled = !name || permission === "granted";
  $$('[data-access]').forEach(button => button.setAttribute("aria-pressed", String((button.getAttribute("data-access") === "read") === readOnly)));
  const badge = $("#cosProjectBadge"); if (badge) badge.textContent = name ? `Project: ${name}` : "No project folder";
  const sideList = $("#projectList"); if (sideList) { sideList.replaceChildren(); if (name) { const item = document.createElement("div"); item.className = "cos-session-row"; item.textContent = name; sideList.append(item); } }
  const tree = $("#projectFileTree"); if (tree) {
    tree.replaceChildren();
    if (permission === "granted") {
      try { const files = await listProjectFiles(250, 5); for (const file of files) { const row = document.createElement("div"); row.className = "cos-file-row"; row.textContent = `${file.kind === "directory" ? "▸" : "·"} ${file.path}`; tree.append(row); } }
      catch (error) { tree.textContent = error instanceof Error ? error.message : String(error); }
    }
  }
}
async function refresh(): Promise<void> {
  try {
    const state = await message<UiState>({ type: "GET_STATE" }); currentState = state;
    renderSessions(state.sessions, state.activeSession?.id); renderEvents(state.events); renderWorkers(state.workers);
    if (state.activeSession && state.activeSession.mode !== selectedMode) {
      selectedMode = state.activeSession.mode;
      const label = $("#composerModeLabel");
      if (label) label.textContent = selectedMode === "manual" ? "Normal" : selectedMode === "goal" ? "Goal" : "Loop";
      const select = $("#chatAutomation") as HTMLSelectElement | null; if (select) select.value = selectedMode === "manual" ? "off" : selectedMode;
      const icon = $("#composerModeIcon"); if (icon) icon.className = `ico ph ${selectedMode === "manual" ? "ph-chat-circle" : selectedMode === "goal" ? "ph-target" : "ph-arrows-clockwise"}`;
      $$('[data-mode]').forEach(button => button.setAttribute("aria-checked", String(button.dataset.mode === (selectedMode === "manual" ? "off" : selectedMode))));
    }
    const title = $("#chatTitle"); if (title && state.activeSession) title.textContent = state.activeSession.title;
    const sub = $("#headerSub"); if (sub) sub.textContent = state.activeTabId === null ? "Open ChatGPT to connect" : "Connected to ChatGPT";
    const connection = $("#cosConnectionState"); if (connection) connection.textContent = state.activeTabId === null ? "Waiting for ChatGPT" : "Connected to a ChatGPT tab";
    const sidebarLabel = $("#sidebarConnectionLabel"); if (sidebarLabel) sidebarLabel.textContent = state.activeTabId === null ? "Connect" : "Connected";
    const sidebarConnection = $("#sidebarConnection"); if (sidebarConnection) { sidebarConnection.setAttribute("aria-label", state.activeTabId === null ? "Not connected" : "Connected to ChatGPT"); sidebarConnection.title = state.activeTabId === null ? "Not connected" : "Connected to ChatGPT"; }
    const popTitle = $("#connectionPopoverTitle"); if (popTitle) popTitle.textContent = state.activeTabId === null ? "Not connected" : "Connected to ChatGPT";
    const popBrowser = $("#connectionPopoverBrowser"); if (popBrowser) popBrowser.textContent = state.activeTabId === null ? "Not seen" : "Active";
    const popToggle = $("#connectionPopoverToggle"); if (popToggle) popToggle.textContent = "Open ChatGPT";
    const externalState = $("#externalBrowserState"); if (externalState) { externalState.textContent = state.activeTabId === null ? "Waiting for ChatGPT" : "Connected"; externalState.setAttribute("data-tone", state.activeTabId === null ? "off" : "on"); }
    const bridgeState = $("#bridgeState"); if (bridgeState) bridgeState.textContent = "Extension installed in this Chrome profile.";
    const extensionStatus = $("#extensionStatus"); if (extensionStatus) extensionStatus.textContent = "Installed";
    const extensionDetail = $("#extensionSetupDetail"); if (extensionDetail) extensionDetail.textContent = "The options page is running. Open ChatGPT to connect a conversation.";
    const extensionBox = $("#extensionStatusBox"); if (extensionBox) extensionBox.setAttribute("data-tone", "ready");
    await renderProject(); updateContextMeter(state.events);
  } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
}
function updateContextMeter(events: RuntimeEvent[]): void {
  const chars = events.reduce((sum, event) => sum + event.content.length, 0);
  const estimate = Math.ceil(chars / 4);
  const percent = Math.min(100, Math.round(estimate / 128_000 * 100));
  const compact = $("#contextMeterCompact"); if (compact) compact.textContent = estimate ? `~${estimate.toLocaleString()} tokens` : "";
  const tokens = $("#contextTokens"); if (tokens) tokens.textContent = estimate.toLocaleString();
  const limit = $("#contextLimit"); if (limit) limit.textContent = "128,000 tokens (estimate)";
  const percentNode = $("#contextPercent"); if (percentNode) percentNode.textContent = `${percent}%`;
  const threshold = $("#contextThreshold"); if (threshold) threshold.textContent = "80%";
  const label = $("#contextLimitLabel"); if (label) label.textContent = "Large-chat warning at";
  const detailLabels = $("#contextMeterInfo")?.querySelectorAll("dt"); if (detailLabels && detailLabels.length > 1) detailLabels[1]!.textContent = "Suggest compact at";
  const notice = $("#contextMeterNotice"); if (notice) notice.textContent = percent >= 80 ? "High context estimate" : "Context estimate";
  const arc = $("#contextMeterArc"); if (arc) { const radius = Number(arc.getAttribute("r") || 18); const circumference = 2 * Math.PI * radius; arc.setAttribute("stroke-dasharray", `${circumference * percent / 100} ${circumference}`); }
  const button = $("#compactSession") as HTMLButtonElement | null; if (button) button.hidden = events.length < 4;
}
async function loadCloudRunnerSettings(): Promise<void> {
  const summary = await getGitHubRunnerSettingsSummary();
  const repo = $("#cloudRunnerRepo") as HTMLInputElement | null;
  const branch = $("#cloudRunnerBranch") as HTMLInputElement | null;
  const os = $("#cloudRunnerOs") as HTMLSelectElement | null;
  const token = $("#cloudRunnerToken") as HTMLInputElement | null;
  const hint = $("#cloudRunnerTokenHint");
  if (repo) repo.value = summary.ownerRepo;
  if (branch) branch.value = summary.branch;
  if (os) os.value = summary.os === "windows-latest" ? "windows-latest" : "ubuntu-latest";
  if (token) { token.value = ""; token.placeholder = summary.hasToken ? "Token saved locally — enter a new token to replace" : "github_pat_…"; }
  if (hint) hint.textContent = summary.hasToken ? "A token is saved locally. Leave blank to keep it, or enter a new token to replace it." : "Fine-grained token. Stored locally in this browser's IndexedDB; never added to chat prompts.";
}

async function saveCloudRunnerForm(): Promise<void> {
  const repo = $("#cloudRunnerRepo") as HTMLInputElement | null;
  const branch = $("#cloudRunnerBranch") as HTMLInputElement | null;
  const os = $("#cloudRunnerOs") as HTMLSelectElement | null;
  const token = $("#cloudRunnerToken") as HTMLInputElement | null;
  const summary = await saveGitHubRunnerSettings({
    token: token?.value || "",
    ownerRepo: repo?.value || "",
    branch: branch?.value || "ai-sandbox",
    os: os?.value === "windows-latest" ? "windows-latest" : "ubuntu-latest"
  });
  if (token) token.value = "";
  await loadCloudRunnerSettings();
  const status = $("#cloudRunnerStatus");
  if (status) { status.textContent = `Settings saved for ${summary.ownerRepo} · ${summary.branch}. ${summary.hasToken ? "Token stored locally." : "No token saved yet."}`; status.classList.remove("is-error"); status.classList.remove("is-ok"); }
}

async function checkCloudRunnerConnection(): Promise<void> {
  const button = $("#cloudRunnerCheck") as HTMLButtonElement | null;
  const status = $("#cloudRunnerStatus");
  try {
    if (button) button.disabled = true;
    if (status) { status.textContent = "Checking GitHub connection and initializing workflow…"; status.classList.remove("is-error", "is-ok"); }
    await saveCloudRunnerForm();
    const result = await checkAndInitGitHubWorkflow();
    if (status) { status.textContent = `Connected as @${result.login} · ${result.repo}. Workflow ${result.workflow}; working branch ${result.workingBranch}.`; status.classList.add("is-ok"); }
  } catch (error) {
    if (status) { status.textContent = error instanceof Error ? error.message : String(error); status.classList.add("is-error"); status.classList.remove("is-ok"); }
  } finally { if (button) button.disabled = false; }
}

async function chooseFolder(): Promise<void> {
  try { const name = await chooseProjectDirectory(); notify(`Project folder connected: ${name}`); await renderProject(); await refresh(); }
  catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
}
function showSetupStep(step: string): void {
  $$('[data-step]').forEach(node => {
    const active = node.getAttribute("data-step") === step;
    (node as HTMLElement).hidden = !active;
    node.classList.toggle("is-active", active);
  });
  $$('[data-rail-step]').forEach(button => {
    const active = button.getAttribute("data-rail-step") === step;
    button.setAttribute("aria-current", String(active));
    button.classList.toggle("is-active", active);
  });
}
function wireUi(): void {
  createLauncher();
  $$("[data-tab]").forEach(button => button.addEventListener("click", () => showTab(button.dataset.tab || "chat")));
  $("#backToChat")?.addEventListener("click", () => showTab("chat"));
  $("#workspaceSettings")?.addEventListener("click", () => showTab("home"));
  $("#sidebarToggle")?.addEventListener("click", () => $("#sidebar")?.classList.toggle("is-collapsed"));
  $("#newChat")?.addEventListener("click", async () => { await message({ type: "OPEN_CHAT" }); showTab("chat"); window.setTimeout(() => void refresh(), 700); });
  const popover = $("#connectionPopover"); if (popover) { popover.hidden = true; popover.style.display = "none"; }
  const goalPanel = $("#sessionControls"); if (goalPanel) { goalPanel.hidden = true; goalPanel.style.display = "none"; }
  const meterInfo = $("#contextMeterInfo"); if (meterInfo) { meterInfo.hidden = true; meterInfo.style.display = "none"; }
  $("#sidebarConnection")?.addEventListener("click", () => { const pop = $("#connectionPopover"); const button = $("#sidebarConnection"); if (pop) { const open = pop.hidden || pop.style.display === "none"; pop.hidden = !open; pop.style.display = open ? "block" : "none"; } if (button) button.setAttribute("aria-expanded", String(pop ? !pop.hidden : false)); });
  $("#connectionPopoverToggle")?.addEventListener("click", async () => { const pop = $("#connectionPopover"); if (pop) { pop.hidden = true; pop.style.display = "none"; } await message({ type: "OPEN_CHAT" }); showTab("chat"); window.setTimeout(() => void refresh(), 700); });
  $("#cosOpenChat")?.addEventListener("click", async () => { await message({ type: "OPEN_CHAT" }); window.setTimeout(() => void refresh(), 900); });
  $("#projectOpenChat")?.addEventListener("click", async () => { await message({ type: "OPEN_CHAT" }); showTab("chat"); window.setTimeout(() => void refresh(), 900); });
  $("#cloudRunnerSave")?.addEventListener("click", async () => { try { await saveCloudRunnerForm(); } catch (error) { const status = $("#cloudRunnerStatus"); if (status) { status.textContent = error instanceof Error ? error.message : String(error); status.classList.add("is-error"); } } });
  $("#cloudRunnerCheck")?.addEventListener("click", () => void checkCloudRunnerConnection());
  $("#cloudRunnerClearToken")?.addEventListener("click", async () => { await removeGitHubRunnerToken(); await loadCloudRunnerSettings(); const status = $("#cloudRunnerStatus"); if (status) { status.textContent = "GitHub token removed from local storage."; status.classList.remove("is-error", "is-ok"); } });
  $("#addProject")?.addEventListener("click", () => void chooseFolder());
  $("#addFolder")?.addEventListener("click", () => void chooseFolder());
  $("#chooseProjectFolder")?.addEventListener("click", () => void chooseFolder());
  $("#grantProjectPermission")?.addEventListener("click", async () => { try { const permission = await requestProjectPermission(); notify(`Project permission: ${permission}`); await renderProject(); } catch (error) { notify(String(error), true); } });
  $$('[data-access]').forEach(button => button.addEventListener("click", async () => { const readOnly = button.getAttribute("data-access") === "read"; await setProjectReadOnly(readOnly); $$('[data-access]').forEach(item => item.setAttribute("aria-pressed", String(item === button))); notify(readOnly ? "Project access set to read-only" : "Project access set to read and write"); await renderProject(); }));
  $("#wizAddFolder")?.addEventListener("click", () => void chooseFolder());
  $("#wizManageFolders")?.addEventListener("click", () => showTab("home"));
  $("#readyChangeAccess")?.addEventListener("click", () => showTab("home"));
  for (const selector of ["#openChatGptBrowser", "#openSelectedChatGpt", "#readyStart"]) $(selector)?.addEventListener("click", async () => { await message({ type: "OPEN_CHAT" }); showTab("chat"); window.setTimeout(() => void refresh(), 800); });
  $("#bridgeDownload")?.addEventListener("click", () => { const url = $("#bridgeDownload")?.getAttribute("data-release-url"); if (url) void chrome.tabs.create({ url }); });
  $("#openExtensionSettings")?.addEventListener("click", () => { void chrome.tabs.create({ url: "chrome://extensions" }); });
  $("#browserReviewExtension")?.addEventListener("click", () => { void chrome.tabs.create({ url: "chrome://extensions" }); });
  $("#browserContinue")?.addEventListener("click", () => showSetupStep("folder"));
  $$('[data-rail-step]').forEach(button => button.addEventListener("click", () => { const step = button.getAttribute("data-rail-step"); if (step) showSetupStep(step); }));

  $("#chatRefresh")?.addEventListener("click", () => void refresh());
  $("#runChecks")?.addEventListener("click", () => void refresh());
  $$('[data-mode]').forEach(button => button.addEventListener("click", () => { const raw = button.getAttribute("data-mode"); setMode(raw === "goal" || raw === "loop" ? raw : "manual"); }));
  const automation = $("#chatAutomation") as HTMLSelectElement | null;
  automation?.addEventListener("change", () => setMode(automation.value === "goal" || automation.value === "loop" ? automation.value : "manual"));
  const composer = $("#composer") as HTMLFormElement | null;
  composer?.addEventListener("submit", async event => {
    event.preventDefault(); const input = $("#chatInput") as HTMLTextAreaElement | null; const text = input?.value.trim() || ""; if (!text) return;
    try {
      if (input) input.value = "";
      const state = await message<UiState>({ type: "GET_STATE" });
      if (state.activeSession && state.activeSession.status === "running") {
        await message({ type: "SET_MODE", mode: modeFromUi() });
        await message({ type: "SEND_MESSAGE", text });
      } else await message({ type: "START_TASK", prompt: text, mode: modeFromUi() });
      notify("Message sent to ChatGPT"); window.setTimeout(() => void refresh(), 500);
    } catch (error) { notify(error instanceof Error ? error.message : String(error), true); }
  });
  $("#compactSession")?.addEventListener("click", async () => { try { await message({ type: "COMPACT_ACTIVE" }); notify("Handoff requested. The extension will resume in a fresh chat."); } catch (error) { notify(error instanceof Error ? error.message : String(error), true); } });
  $("#cancelCompaction")?.addEventListener("click", async () => { try { await message({ type: "CANCEL_COMPACTION" }); notify("Compaction cancelled"); } catch (error) { notify(error instanceof Error ? error.message : String(error), true); } });
  $("#cosGoalSettings")?.addEventListener("click", () => { const panel = $("#sessionControls"); const button = $("#cosGoalSettings"); if (panel && button) { const open = panel.hidden || panel.style.display === "none"; panel.hidden = !open; panel.style.display = open ? "block" : "none"; button.setAttribute("aria-expanded", String(open)); } });
  $("#contextMeterButton")?.addEventListener("click", () => { const info = $("#contextMeterInfo"); const button = $("#contextMeterButton"); if (info && button) { const open = info.hidden || info.style.display === "none"; info.hidden = !open; info.style.display = open ? "block" : "none"; button.setAttribute("aria-expanded", String(open)); } });
  $("#contextDisplay")?.addEventListener("click", () => { const meter = $("#contextMeter"); if (meter) meter.classList.toggle("show-token-values"); });
  $("#saveSessionObjective")?.addEventListener("click", async () => { const objective = ($("#sessionObjective") as HTMLTextAreaElement | null)?.value.trim() || ""; const mode = (($("#sessionObjectiveMode") as HTMLSelectElement | null)?.value === "loop" ? "loop" : "goal") as RunMode; try { await message({ type: "SET_OBJECTIVE", objective, mode }); setMode(mode); notify("Goal saved for this chat"); } catch (error) { notify(error instanceof Error ? error.message : String(error), true); } });
  $("#stopGoal")?.addEventListener("click", () => void message({ type: "STOP_TASK" }).then(() => notify("Run stopped")));
  const maxWorkers = $("#maWorkers") as HTMLInputElement | null;
  maxWorkers?.addEventListener("change", () => { const value = Math.max(1, Math.min(4, Number(maxWorkers.value) || 4)); void setValue("max-workers", value); });
  const savedMode = $("#sessionObjectiveMode") as HTMLSelectElement | null;
  if (savedMode) savedMode.value = "goal";
  showTab("chat");
  showSetupStep("browser");
}
async function init(): Promise<void> {
  wireUi();
  const saved = { maxWorkers: await getValue<number>("max-workers") };
  const maxWorkers = $("#maWorkers") as HTMLInputElement | null; if (maxWorkers) maxWorkers.value = String(saved.maxWorkers ?? 4);
  await loadCloudRunnerSettings();
  await refresh();
  window.setInterval(() => void refresh(), 2500);
  chrome.runtime.onMessage.addListener(message => { if ((message as { type?: string })?.type === "REFRESH_STATE") void refresh(); });
}
void init();
