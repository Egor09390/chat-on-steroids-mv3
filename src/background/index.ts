import { ensureOffscreen, handleContentMessage, handlePort, handleTabRemoved, handleUiMessage, recoverCloudRuns, recoverRuns, rememberTab } from "./orchestrator";
import type { BackgroundMessage } from "../shared/protocol";

chrome.action.onClicked.addListener(() => { void chrome.runtime.openOptionsPage(); });
chrome.runtime.onInstalled.addListener(() => {
  void ensureOffscreen();
  chrome.alarms.create("cos-recovery", { periodInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(() => { chrome.alarms.create("cos-recovery", { periodInMinutes: 1 }); void ensureOffscreen(); void recoverRuns(); void recoverCloudRuns(); });
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === "cos-recovery") void recoverRuns();
  else if (alarm.name === "cos-cloud-runner-recovery") void recoverCloudRuns();
});
chrome.runtime.onConnect.addListener(port => { if (port.name === "cos-chat") void handlePort(port); });
chrome.tabs.onRemoved.addListener(tabId => { void handleTabRemoved(tabId); });
chrome.tabs.onActivated.addListener(info => { void chrome.tabs.get(info.tabId).then(tab => { if (tab.url?.startsWith("https://chatgpt.com/")) return rememberTab(info.tabId); }).catch(() => undefined); });
chrome.runtime.onMessage.addListener((raw: BackgroundMessage & { target?: string }, sender, sendResponse) => {
  if (!raw || typeof raw.type !== "string") return;
  const work = raw.target === "cos-orchestrator"
    ? handleContentMessage(raw as unknown as import("../shared/protocol").PortMessage, sender)
    : handleUiMessage(raw);
  work.then(sendResponse).catch(error => sendResponse({ error: error instanceof Error ? error.message : String(error) }));
  return true;
});
void ensureOffscreen();
