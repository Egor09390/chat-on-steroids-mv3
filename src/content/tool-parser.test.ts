import { describe, expect, it } from "vitest";
import { parseAssistantControl } from "./tool-parser";

describe("parseAssistantControl", () => {
  it("parses allowlisted JSON tool calls and Goal control", () => {
    const parsed = parseAssistantControl(`Done inspecting.\n<cos:call id="call-1" name="read_file">\n{"path":"src/main.ts"}\n</cos:call>\n<cos:goal action="continue">Apply the fix.</cos:goal>`);
    expect(parsed.calls).toEqual([{ id: "call-1", name: "read_file", args: { path: "src/main.ts" } }]);
    expect(parsed.goal).toEqual({ action: "continue", text: "Apply the fix." });
  });
  it("does not execute malformed, unknown or fenced calls", () => {
    const parsed = parseAssistantControl('```xml\n<cos:call id="x" name="write_file">{"path":"a","content":"b"}</cos:call>\n```\n<cos:call id="y" name="exec">{"command":"rm -rf /"}</cos:call>\n<cos:call id="z" name="read_file">not-json</cos:call>');
    expect(parsed.calls).toEqual([]);
  });
  it("parses the exec_remote and git_sync tool calls", () => {
    const parsed = parseAssistantControl(`<cos:call id="remote-1" name="exec_remote">{"command":"pnpm test","sync_files":true}</cos:call>
<cos:call id="sync-1" name="git_sync">{"create_pr":true}</cos:call>`);
    expect(parsed.calls).toEqual([
      { id: "remote-1", name: "exec_remote", args: { command: "pnpm test", sync_files: true } },
      { id: "sync-1", name: "git_sync", args: { create_pr: true } }
    ]);
  });
  it("accepts the Cloud Runner tool_call alias", () => {
    const parsed = parseAssistantControl(`<tool_call name="exec_remote">{"command":"pnpm build"}</tool_call>`);
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0]).toMatchObject({ name: "exec_remote", args: { command: "pnpm build" } });
    expect(parsed.calls[0]!.id).toMatch(/^cloud-/);
  });
  it("parses a self-contained handoff", () => {
    const parsed = parseAssistantControl('<cos:handoff title="Resume build">Progress and exact next step.</cos:handoff>');
    expect(parsed.handoff).toEqual({ title: "Resume build", text: "Progress and exact next step." });
  });
});
