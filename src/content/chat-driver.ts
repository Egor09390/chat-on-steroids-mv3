import type { PortMessage } from "../shared/protocol";
import { parseAssistantControl } from "./tool-parser";

function visible(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && getComputedStyle(element).visibility !== "hidden";
}
function composer(): HTMLElement | null {
  const selectors = ['#prompt-textarea', '[data-testid="prompt-textarea"]', 'textarea[placeholder]', '[contenteditable="true"][role="textbox"]'];
  for (const selector of selectors) { const element = document.querySelector<HTMLElement>(selector); if (element && visible(element)) return element; }
  return null;
}
function messageNodes(role: "assistant" | "user"): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(`[data-message-author-role="${role}"]`));
}
function nodeText(element: HTMLElement | undefined): string { return element?.innerText?.trim() || element?.textContent?.trim() || ""; }
function conversationId(): string | null { return /\/c\/([^/?#]+)/.exec(location.pathname)?.[1] ?? null; }
function isGenerating(): boolean {
  const selectors = ['[data-testid="stop-button"]', 'button[aria-label*="Stop generating"]', 'button[aria-label="Stop"]'];
  return selectors.some(selector => visible(document.querySelector(selector)));
}
function setComposerText(element: HTMLElement, text: string): void {
  element.focus();
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(element, text);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  } else {
    element.replaceChildren();
    element.textContent = text;
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  }
}
async function sendToComposer(text: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  let input: HTMLElement | null = null;
  while (Date.now() < deadline && !(input = composer())) await new Promise(resolve => setTimeout(resolve, 300));
  if (!input) throw new Error("ChatGPT composer was not found. Open a standard chat and try again.");
  setComposerText(input, text);
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const send = document.querySelector<HTMLElement>('[data-testid="send-button"], button[aria-label="Send prompt"], button[aria-label="Send message"]');
  if (!send || (send instanceof HTMLButtonElement && send.disabled)) throw new Error("ChatGPT's Send button is not available.");
  send.click();
}

export class ChatDriver {
  private port: chrome.runtime.Port | null = null;
  private observer: MutationObserver | null = null;
  private settleTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private lastAssistantText = "";
  private lastUserText = "";
  private pendingUserText = "";
  private generationSeen = false;
  private lastHandledAssistant = "";
  private readySent = false;
  private readonly runtimeListener = (message: unknown) => this.onMessage(message as PortMessage);

  start(): void {
    this.lastAssistantText = nodeText(messageNodes("assistant").at(-1));
    this.lastHandledAssistant = this.lastAssistantText;
    this.lastUserText = nodeText(messageNodes("user").at(-1));
    this.observer = new MutationObserver(() => this.observe());
    this.observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["disabled", "data-testid"] });
    chrome.runtime.onMessage.addListener(this.runtimeListener);
    this.connect();
    this.observe();
  }
  private connect(): void {
    try {
      const port = chrome.runtime.connect({ name: "cos-chat" });
      this.port = port;
      port.onMessage.addListener(message => this.onMessage(message as PortMessage));
      port.onDisconnect.addListener(() => {
        this.port = null; this.readySent = false;
        if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
        this.reconnectTimer = window.setTimeout(() => this.connect(), 1200);
      });
      this.observe();
    } catch { this.reconnectTimer = window.setTimeout(() => this.connect(), 2000); }
  }
  private onMessage(message: PortMessage): void {
    if (message.type === "SEND_PROMPT") void sendToComposer(message.text).catch(error => this.post({ type: "TURN_FINISHED", conversationId: conversationId(), userText: "", assistantText: `Extension send error: ${String(error)}` }));
    else if (message.type === "START_TASK") void sendToComposer(message.prompt).catch(error => this.post({ type: "TURN_FINISHED", conversationId: conversationId(), userText: "", assistantText: `Extension send error: ${String(error)}` }));
    else if (message.type === "STOP_GENERATION") {
      const stop = document.querySelector<HTMLElement>('[data-testid="stop-button"], button[aria-label*="Stop generating"], button[aria-label="Stop"]');
      if (stop && visible(stop)) stop.click();
    } else if (message.type === "PING") this.observe();
  }
  private post(message: unknown): void {
    const type = (message as { type?: string })?.type;
    if (type === "CHAT_READY" || type === "TURN_FINISHED" || type === "TOOL_CALLS") {
      void chrome.runtime.sendMessage({ target: "cos-orchestrator", ...(message as Record<string, unknown>) }).catch(() => undefined);
      return;
    }
    try { this.port?.postMessage(message); } catch { /* The service worker may have restarted; the port reconnects. */ }
  }
  private observe(): void {
    if (!this.readySent && composer()) {
      this.readySent = true;
      this.post({ type: "CHAT_READY", conversationId: conversationId(), title: document.title || "ChatGPT" });
    }
    const userText = nodeText(messageNodes("user").at(-1));
    if (userText && userText !== this.lastUserText) {
      this.lastUserText = userText;
      this.pendingUserText = userText;
      this.generationSeen = true;
    }
    const assistantText = nodeText(messageNodes("assistant").at(-1));
    if (isGenerating()) this.generationSeen = true;
    if (assistantText && assistantText !== this.lastAssistantText) this.lastAssistantText = assistantText;
    if (this.generationSeen && this.pendingUserText && assistantText && !isGenerating() && assistantText !== this.lastHandledAssistant) {
      if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
      this.settleTimer = window.setTimeout(() => this.finishTurn(), 1100);
    }
  }
  private finishTurn(): void {
    const assistantText = nodeText(messageNodes("assistant").at(-1));
    if (!assistantText || !this.pendingUserText || isGenerating() || assistantText === this.lastHandledAssistant) return;
    this.lastHandledAssistant = assistantText;
    const parsed = parseAssistantControl(assistantText);
    if (parsed.calls.length) this.post({ type: "TOOL_CALLS", conversationId: conversationId(), userText: this.pendingUserText, calls: parsed.calls, assistantText });
    else this.post({ type: "TURN_FINISHED", conversationId: conversationId(), userText: this.pendingUserText, assistantText });
    this.pendingUserText = "";
    this.generationSeen = false;
  }
  stop(): void {
    this.observer?.disconnect();
    chrome.runtime.onMessage.removeListener(this.runtimeListener);
    if (this.settleTimer !== null) window.clearTimeout(this.settleTimer);
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    this.port?.disconnect();
  }
}
