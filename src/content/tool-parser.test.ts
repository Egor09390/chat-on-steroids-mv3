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
  it("parses a self-contained handoff", () => {
    const parsed = parseAssistantControl('<cos:handoff title="Resume build">Progress and exact next step.</cos:handoff>');
    expect(parsed.handoff).toEqual({ title: "Resume build", text: "Progress and exact next step." });
  });
});
