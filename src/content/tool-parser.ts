import type { ToolCall, ToolName } from "../shared/protocol";
const ALLOWED = new Set<ToolName>(["list_files", "read_file", "write_file", "apply_patch", "spawn_agent", "message_agent", "wait_for_agents", "compact_resume"]);
export interface ParsedControl { calls: ToolCall[]; goal: { action: "continue" | "complete"; text: string } | null; handoff: { title: string; text: string } | null; }
export function parseAssistantControl(text: string): ParsedControl {
  const source = text.replace(/```[\s\S]*?```/g, "");
  const calls: ToolCall[] = [];
  const seen = new Set<string>();
  const pattern = /<cos:call\s+id="([A-Za-z0-9._:-]{1,100})"\s+name="([a-z_]+)"\s*>([\s\S]*?)<\/cos:call>/g;
  for (const match of source.matchAll(pattern)) {
    if (calls.length >= 8) break;
    if (seen.has(match[1]!)) continue;
    const name = match[2] as ToolName;
    if (!ALLOWED.has(name)) continue;
    try {
      const args = JSON.parse(match[3]!.trim()) as unknown;
      if (typeof args === "object" && args !== null && !Array.isArray(args)) { calls.push({ id: match[1]!, name, args: args as Record<string, unknown> }); seen.add(match[1]!); }
    } catch { /* Malformed tool blocks are ordinary assistant text and are not executed. */ }
  }
  const goalMatch = /<cos:goal\s+action="(continue|complete)"\s*>([\s\S]*?)<\/cos:goal>/i.exec(source);
  const handoffMatch = /<cos:handoff(?:\s+title="([^"]{0,120})")?\s*>([\s\S]*?)<\/cos:handoff>/i.exec(source);
  return {
    calls,
    goal: goalMatch ? { action: goalMatch[1] as "continue" | "complete", text: goalMatch[2]!.trim() } : null,
    handoff: handoffMatch ? { title: handoffMatch[1]?.trim() || "Resumed task", text: handoffMatch[2]!.trim() } : null
  };
}
