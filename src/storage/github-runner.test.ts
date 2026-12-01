import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  CLOUD_RUNNER_WORKFLOW,
  calculateTreeDelta,
  extractTaggedRunOutput,
  isIgnoredPath,
  mapArtifactEntries,
  matchesWorkflowRunTag,
  trimActionLogs,
  type TreeFile
} from "./github-runner";

const workflow = ".github/workflows/cos-agent-exec.yml";

describe("GitHub Cloud Runner helpers", () => {
  it("keeps the bootstrap workflow identical to the checked-in Actions workflow", () => {
    const checkedIn = readFileSync(new URL("../../.github/workflows/cos-agent-exec.yml", import.meta.url), "utf8").trimEnd();
    expect(CLOUD_RUNNER_WORKFLOW.trimEnd()).toBe(checkedIn);
  });

  it("calculates only changed, new and removed Git blobs", () => {
    const local: TreeFile[] = [
      { path: "src/same.ts", sha: "same", type: "blob" },
      { path: "src/change.ts", sha: "new-sha", type: "blob" },
      { path: "docs/new.md", sha: "new-file", type: "blob" }
    ];
    const remote: TreeFile[] = [
      { path: "src/same.ts", sha: "same", type: "blob" },
      { path: "src/change.ts", sha: "old-sha", type: "blob" },
      { path: "docs/removed.md", sha: "removed", type: "blob" },
      { path: workflow, sha: "workflow-sha", type: "blob" },
      { path: "src", sha: "tree-sha", type: "tree" }
    ];
    expect(calculateTreeDelta(local, remote)).toEqual({
      updates: ["docs/new.md", "src/change.ts"],
      deletions: ["docs/removed.md"]
    });
  });

  it("honors .gitignore patterns and hard exclusions", () => {
    const rules = "*.secret\nbuild/\n!build/keep.txt";
    expect(isIgnoredPath("config/api.secret", rules)).toBe(true);
    expect(isIgnoredPath("build/output.js", rules)).toBe(true);
    expect(isIgnoredPath("build/keep.txt", rules)).toBe(false);
    expect(isIgnoredPath("dist/app.js", "!dist/app.js")).toBe(true);
    expect(isIgnoredPath("node_modules/pkg/index.js", "")).toBe(true);
    expect(isIgnoredPath(".env.production", "!*.production")).toBe(true);
    expect(isIgnoredPath("certs/client.pem", "")).toBe(true);
  });

  it("keeps the tail and useful error context in long Actions logs", () => {
    const lines = Array.from({ length: 320 }, (_, index) => "build output line " + index);
    lines[28] = "ERROR: TypeScript compilation failed";
    const trimmed = trimActionLogs(lines.join("\n"), 180);
    expect(trimmed.split("\n").length).toBeLessThanOrEqual(181);
    expect(trimmed).toContain("ERROR: TypeScript compilation failed");
    expect(trimmed).toContain("build output line 319");
    expect(trimmed).toContain("earlier log lines omitted");
    const huge = trimActionLogs("ERROR: keep this diagnostic\n" + "x".repeat(50_000));
    expect(huge.length).toBeLessThanOrEqual(20_000);
    expect(huge).toContain("ERROR: keep this diagnostic");
  });

  it("extracts the tagged command output and exit status", () => {
    const parsed = extractTaggedRunOutput("setup noise\nCOS_RUN_BEGIN:abc-123\nhello\nCOS_RUN_END:abc-123:7\npost-job noise", "abc-123");
    expect(parsed).toEqual({ logs: "hello", exitStatus: 7 });
  });

  it("matches a workflow run by the exact orchestrator tag", () => {
    expect(matchesWorkflowRunTag({ display_title: "COS-8d6b0d14-1234" }, "8d6b0d14-1234")).toBe(true);
    expect(matchesWorkflowRunTag({ display_title: "COS-another-run" }, "8d6b0d14-1234")).toBe(false);
  });

  it("maps downloaded artifact files into the selected local destination safely", () => {
    expect(mapArtifactEntries(["dist/app.js", "dist/assets/main.css", "../escape.txt"], "dist/**")).toEqual([
      { archivePath: "dist/app.js", localPath: "dist/app.js" },
      { archivePath: "dist/assets/main.css", localPath: "dist/assets/main.css" }
    ]);
    expect(mapArtifactEntries(["app.exe"], "build/*.exe")).toEqual([{ archivePath: "app.exe", localPath: "build/app.exe" }]);
  });
});
