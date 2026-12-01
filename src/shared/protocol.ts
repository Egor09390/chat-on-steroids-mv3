export type ChatRole = "prime" | "worker";
export type RunMode = "manual" | "goal" | "loop";
export type ToolName = "list_files" | "read_file" | "write_file" | "apply_patch" | "spawn_agent" | "message_agent" | "wait_for_agents" | "compact_resume" | "exec_remote" | "git_sync";

export interface RuntimeSession {
  id: string;
  conversationId: string | null;
  tabId: number;
  title: string;
  role: ChatRole;
  workerId: string | null;
  mode: RunMode;
  status: "idle" | "running" | "complete" | "stopped" | "error";
  objective: string;
  createdAt: number;
  updatedAt: number;
}
export interface RuntimeEvent {
  id: string;
  sessionId: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  createdAt: number;
  toolName?: ToolName;
  metadata?: Record<string, unknown>;
}

export interface CloudRunRecord {
  id: string;
  owner: string;
  repo: string;
  branch: string;
  sessionId: string;
  tabId: number;
  callId: string;
  status: string;
  runId: number | null;
  conclusion: string | null;
  artifactPath: string;
  sync: { changed: boolean; added: number; updated: number; deleted: number; commit: string | null } | null;
  result: unknown;
  delivered: boolean;
  createdAt: number;
  completedAt: number | null;
  error?: string;
}

export interface WorkerRecord {
  id: string;
  parentSessionId: string;
  tabId: number | null;
  task: string;
  status: "opening" | "running" | "finished" | "failed" | "stopped";
  result: string;
  sessionId?: string;
  createdAt: number;
  updatedAt: number;
}
export interface ToolCall {
  id: string;
  name: ToolName;
  args: Record<string, unknown>;
}
export type PortMessage =
  | { type: "CHAT_READY"; conversationId: string | null; title: string }
  | { type: "TURN_FINISHED"; conversationId: string | null; userText: string; assistantText: string }
  | { type: "TOOL_CALLS"; conversationId: string | null; userText: string; calls: ToolCall[]; assistantText: string }
  | { type: "SEND_PROMPT"; text: string }
  | { type: "SET_ROLE"; role: ChatRole; workerId: string | null; sessionId: string }
  | { type: "STOP_GENERATION" }
  | { type: "START_TASK"; prompt: string; mode: RunMode; sessionId: string }
  | { type: "PING" };
export type BackgroundMessage =
  | { type: "START_TASK"; prompt: string; mode: RunMode }
  | { type: "STOP_TASK" }
  | { type: "OPEN_CHAT" }
  | { type: "CHOOSE_PROJECT" }
  | { type: "GET_STATE" }
  | { type: "SET_MODE"; mode: RunMode }
  | { type: "SET_OBJECTIVE"; objective: string; mode: RunMode }
  | { type: "SEND_MESSAGE"; text: string }
  | { type: "COMPACT_ACTIVE" }
  | { type: "CANCEL_COMPACTION" }
  | { type: "REFRESH_STATE" };
export interface UiState {
  activeTabId: number | null;
  activeSession: RuntimeSession | null;
  sessions: RuntimeSession[];
  events: RuntimeEvent[];
  workers: WorkerRecord[];
  projectName: string | null;
  projectPermission: PermissionState;
}
export type PermissionState = "granted" | "prompt" | "denied" | "missing";
