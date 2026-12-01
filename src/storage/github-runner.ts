import { strFromU8, unzipSync } from "fflate";
import { fileExists, listProjectFiles, readFileBytes, readTextFile, writeFileBytes } from "./fs-access";
import { getValue, listCloudRuns, saveCloudRun, setValue } from "./indexed-db";
import type { CloudRunRecord } from "../shared/protocol";

const API = "https://api.github.com";
const SETTINGS_KEY = "github-runner-settings";
const WORKFLOW_PATH = ".github/workflows/cos-agent-exec.yml";
const MAX_SYNC_FILE_BYTES = 50 * 1024 * 1024;
const MAX_COMMAND_CHARS = 16_000;
const POLL_INTERVAL_MS = 4_000;
const RUN_TIMEOUT_MS = 60 * 60 * 1_000;
const activePolls = new Set<string>();

export type GitHubRunnerOS = "ubuntu-latest" | "windows-latest" | "macos-latest";
export interface GitHubRunnerSettings {
  token: string;
  owner: string;
  repo: string;
  branch: string;
  os: GitHubRunnerOS;
}
export interface GitHubRunnerSettingsInput { token?: string; ownerRepo: string; branch: string; os: GitHubRunnerOS; }
export interface GitHubRunnerSettingsSummary { ownerRepo: string; branch: string; os: GitHubRunnerOS; hasToken: boolean; }
export interface TreeFile { path: string; sha: string; mode?: string; type?: string; }
export interface TreeDelta { updates: string[]; deletions: string[]; }
export interface RemoteRunContext { sessionId: string; tabId: number; callId: string; }
interface GitHubUser { login: string; }
interface GitHubRepo { default_branch: string; full_name: string; }
interface GitHubBranch { commit: { sha: string; commit: { tree: { sha: string } } }; }
interface GitHubTree { sha: string; tree: TreeFile[]; truncated: boolean; }
interface GitHubContent { sha: string; content: string; encoding: string; }
interface GitHubWorkflowRun { id: number; status: string; conclusion: string | null; display_title?: string; name?: string; run_name?: string; html_url?: string; created_at?: string; }
interface GitHubWorkflowRuns { workflow_runs: GitHubWorkflowRun[]; }
interface GitHubJob { id: number; name: string; status: string; conclusion: string | null; }
interface GitHubJobs { jobs: GitHubJob[]; }
interface GitHubArtifact { id: number; name: string; expired: boolean; }
interface GitHubArtifacts { artifacts: GitHubArtifact[]; }
interface GitHubPullRequest { html_url: string; number: number; }

export interface RemoteRunResult {
  run_id_tag: string; run_id: number; run_url: string | null; status: string; conclusion: string | null;
  exit_status: number; logs: string;
  sync: { changed: boolean; added: number; updated: number; deleted: number; commit: string | null } | null;
  artifact: { downloaded: boolean; files: string[]; warning?: string };
}
interface CloudApiError extends Error { status: number; }

export const CLOUD_RUNNER_WORKFLOW = [
  "name: COS Cloud Runner",
  "run-name: COS-" + "$" + "{{ inputs.run_id_tag }}",
  "on:",
  "  workflow_dispatch:",
  "    inputs:",
  "      command:",
  "        description: Shell or PowerShell command to execute",
  "        type: string",
  "        required: true",
  "      os:",
  "        description: GitHub-hosted runner image",
  "        type: choice",
  "        required: true",
  "        default: ubuntu-latest",
  "        options:",
  "          - ubuntu-latest",
  "          - windows-latest",
  "          - macos-latest",
  "      artifact_path:",
  "        description: Optional build output path or glob",
  "        type: string",
  "        required: false",
  "        default: ''",
  "      run_id_tag:",
  "        description: Unique extension-generated run identifier",
  "        type: string",
  "        required: true",
  "permissions:",
  "  contents: read",
  "jobs:",
  "  execute:",
  "    name: Execute command " + "$" + "{{ inputs.run_id_tag }}",
  "    runs-on: " + "$" + "{{ inputs.os }}",
  "    timeout-minutes: 55",
  "    steps:",
  "      - name: Checkout working branch",
  "        uses: actions/checkout@v4",
  "        with:",
  "          ref: " + "$" + "{{ github.ref }}",
  "      - name: Execute command (Linux and macOS)",
  "        if: runner.os != 'Windows'",
  "        id: execute-unix",
  "        shell: bash",
  "        env:",
  "          COS_COMMAND: " + "$" + "{{ inputs.command }}",
  "          COS_RUN_ID_TAG: " + "$" + "{{ inputs.run_id_tag }}",
  "        run: |",
  "          printf 'COS_RUN_BEGIN:%s\\n' \"$COS_RUN_ID_TAG\"",
  "          script=\"$RUNNER_TEMP/cos-command.sh\"",
  "          printf '%s' \"$COS_COMMAND\" > \"$script\"",
  "          set +e",
  "          bash -e \"$script\" 2>&1",
  "          exit_status=$?",
  "          printf 'COS_RUN_END:%s:%s\\n' \"$COS_RUN_ID_TAG\" \"$exit_status\"",
  "          printf 'exit_status=%s\\n' \"$exit_status\" >> \"$GITHUB_OUTPUT\"",
  "          exit \"$exit_status\"",
  "      - name: Execute command (Windows)",
  "        if: runner.os == 'Windows'",
  "        id: execute-windows",
  "        shell: pwsh",
  "        env:",
  "          COS_COMMAND: " + "$" + "{{ inputs.command }}",
  "          COS_RUN_ID_TAG: " + "$" + "{{ inputs.run_id_tag }}",
  "        run: |",
  "          $ErrorActionPreference = 'Stop'",
  "          Write-Output \"COS_RUN_BEGIN:$env:COS_RUN_ID_TAG\"",
  "          $script = Join-Path $env:RUNNER_TEMP 'cos-command.ps1'",
  "          [System.IO.File]::WriteAllText($script, $env:COS_COMMAND, [System.Text.UTF8Encoding]::new($false))",
  "          $exitStatus = 0",
  "          try {",
  "            & $script",
  "            $commandSucceeded = $?",
  "            $nativeExitCode = $LASTEXITCODE",
  "            if ($null -ne $nativeExitCode) { $exitStatus = [int]$nativeExitCode } elseif (-not $commandSucceeded) { $exitStatus = 1 }",
  "          } catch {",
  "            [Console]::Error.WriteLine($_.ToString())",
  "            $exitStatus = 1",
  "          }",
  "          Write-Output (\"COS_RUN_END:$env:COS_RUN_ID_TAG:\" + $exitStatus)",
  "          \"exit_status=$exitStatus\" | Out-File -FilePath $env:GITHUB_OUTPUT -Append -Encoding utf8",
  "          exit $exitStatus",
  "      - name: Upload build artifact",
  "        if: always() && inputs.artifact_path != ''",
  "        uses: actions/upload-artifact@v4",
  "        with:",
  "          name: cos-build-" + "$" + "{{ inputs.run_id_tag }}",
  "          path: " + "$" + "{{ inputs.artifact_path }}",
  "          if-no-files-found: warn",
  "          retention-days: 7",
  ""
].join("\n");

export class GitHubRunnerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.name = "GitHubRunnerError"; this.status = status; }
}

function parseOwnerRepo(value: string): { owner: string; repo: string } {
  const parts = value.trim().split("/");
  if (parts.length !== 2 || !/^[A-Za-z0-9_.-]+$/.test(parts[0]!) || !/^[A-Za-z0-9_.-]+$/.test(parts[1]!)) {
    throw new Error("Enter Owner/Repo, for example octocat/hello-world.");
  }
  return { owner: parts[0]!, repo: parts[1]! };
}

function validateBranch(branch: string): string {
  const value = branch.trim();
  const segments = value.split("/");
  if (!value || value.length > 240 || value.startsWith("-") || value.endsWith("/") || value.includes("..") || value.includes("//") || value.includes("@{") || value === "@" || value.startsWith(".") || value.endsWith(".") || /[\s~^:?*\[\]\\]/.test(value) || segments.some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Working Branch is not a valid Git branch name.");
  }
  return value;
}

export async function saveGitHubRunnerSettings(input: GitHubRunnerSettingsInput): Promise<GitHubRunnerSettingsSummary> {
  const current = await getValue<GitHubRunnerSettings>(SETTINGS_KEY);
  const target = parseOwnerRepo(input.ownerRepo);
  const branch = validateBranch(input.branch || "ai-sandbox");
  if (!["ubuntu-latest", "windows-latest", "macos-latest"].includes(input.os)) throw new Error("Unsupported GitHub runner OS.");
  const token = input.token?.trim() || current?.token || "";
  await setValue<GitHubRunnerSettings>(SETTINGS_KEY, { token, owner: target.owner, repo: target.repo, branch, os: input.os });
  return { ownerRepo: target.owner + "/" + target.repo, branch, os: input.os, hasToken: Boolean(token) };
}

export async function getGitHubRunnerSettingsSummary(): Promise<GitHubRunnerSettingsSummary> {
  const value = await getValue<GitHubRunnerSettings>(SETTINGS_KEY);
  return { ownerRepo: value ? value.owner + "/" + value.repo : "", branch: value?.branch ?? "ai-sandbox", os: value?.os ?? "ubuntu-latest", hasToken: Boolean(value?.token) };
}

export async function removeGitHubRunnerToken(): Promise<void> {
  const current = await getValue<GitHubRunnerSettings>(SETTINGS_KEY);
  if (current) await setValue<GitHubRunnerSettings>(SETTINGS_KEY, { ...current, token: "" });
}

async function requireSettings(): Promise<GitHubRunnerSettings> {
  const settings = await getValue<GitHubRunnerSettings>(SETTINGS_KEY);
  if (!settings?.token) throw new Error("Configure a GitHub PAT in Settings → Cloud Runner first.");
  if (!settings.owner || !settings.repo) throw new Error("Configure Owner/Repo in Settings → Cloud Runner first.");
  return settings;
}

function apiHeaders(settings: GitHubRunnerSettings, json = false): Headers {
  const headers = new Headers();
  headers.set("Accept", "application/vnd.github+json");
  headers.set("Authorization", "Bearer " + settings.token);
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  if (json) headers.set("Content-Type", "application/json");
  return headers;
}

function safeApiMessage(message: string, token: string): string {
  return message.replaceAll(token, "[redacted]").replace(/github_pat_[A-Za-z0-9_]+/g, "[redacted]").replace(/gh[pousr]_[A-Za-z0-9_]+/g, "[redacted]");
}

async function githubJson<T>(settings: GitHubRunnerSettings, path: string, init: RequestInit = {}): Promise<T> {
  const headers = apiHeaders(settings, Boolean(init.body));
  new Headers(init.headers).forEach((value, key) => headers.set(key, value));
  const response = await fetch(API + path, { ...init, headers, redirect: "follow", cache: "no-store" });
  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    let message = raw;
    try { message = (JSON.parse(raw) as { message?: string }).message ?? raw; } catch { /* Plain-text API error. */ }
    throw new GitHubRunnerError(response.status, "GitHub API " + response.status + ": " + safeApiMessage(message.slice(0, 500), settings.token));
  }
  if (response.status === 204) return undefined as T;
  return await response.json() as T;
}

async function githubBytes(settings: GitHubRunnerSettings, path: string): Promise<Uint8Array> {
  const response = await fetch(API + path, { headers: apiHeaders(settings), redirect: "follow", cache: "no-store" });
  if (!response.ok) {
    const raw = await response.text().catch(() => "");
    throw new GitHubRunnerError(response.status, "GitHub download failed (" + response.status + "): " + safeApiMessage(raw.slice(0, 300), settings.token));
  }
  return new Uint8Array(await response.arrayBuffer());
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunk, bytes.length)));
  return btoa(binary);
}

function base64ToUtf8(value: string): string {
  const binary = atob(value.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

async function gitBlobSha(bytes: Uint8Array): Promise<string> {
  const header = new TextEncoder().encode("blob " + bytes.length + "\0");
  const input = new Uint8Array(header.length + bytes.length);
  input.set(header, 0); input.set(bytes, header.length);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", input));
  return Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function calculateTreeDelta(local: TreeFile[], remote: TreeFile[], protectedPaths: string[] = [WORKFLOW_PATH]): TreeDelta {
  const localByPath = new Map(local.map(file => [file.path, file.sha]));
  const remoteBlobs = remote.filter(file => file.type === undefined || file.type === "blob");
  const remoteByPath = new Map(remoteBlobs.map(file => [file.path, file.sha]));
  const updates = local.filter(file => remoteByPath.get(file.path) !== file.sha).map(file => file.path).sort();
  const deletions = remoteBlobs.filter(file => !localByPath.has(file.path) && !protectedPaths.includes(file.path)).map(file => file.path).sort();
  return { updates, deletions };
}

function hardIgnored(path: string): boolean {
  return path.split("/").some(part => {
    const lower = part.toLowerCase();
    return [".git", "node_modules", "dist", ".ds_store", "coverage", ".vite", ".env", ".npmrc"].includes(lower)
      || lower.startsWith(".env.") || /\.(pem|key|p12|pfx|keystore)$/.test(lower)
      || lower === "id_rsa" || lower.startsWith("id_rsa.") || lower === "id_ed25519" || lower.startsWith("id_ed25519.");
  });
}

function globRegex(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") { i++; source += "(?:.*/)?"; } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
  }
  return new RegExp(source);
}

export function isIgnoredPath(path: string, gitignore: string): boolean {
  if (hardIgnored(path)) return true;
  let ignored = false;
  for (const raw of gitignore.split(/\r?\n/)) {
    let pattern = raw.trim();
    if (!pattern || pattern.startsWith("#")) continue;
    const negate = pattern.startsWith("!");
    if (negate) pattern = pattern.slice(1);
    if (!pattern) continue;
    const anchored = pattern.startsWith("/");
    pattern = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
    if (!pattern) continue;
    const hasSlash = pattern.includes("/");
    const body = globRegex(pattern).source;
    const expression = hasSlash || anchored
      ? new RegExp("^" + body + "(?:/.*)?$")
      : new RegExp("(?:^|/)" + body + "(?:/.*)?$");
    if (expression.test(path)) ignored = !negate;
  }
  return ignored;
}

async function ensureWorkingBranch(settings: GitHubRunnerSettings, defaultBranch?: string): Promise<void> {
  const baseBranch = defaultBranch ?? (await githubJson<GitHubRepo>(settings, "/repos/" + settings.owner + "/" + settings.repo)).default_branch;
  if (settings.branch === baseBranch) return;
  try { await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/branches/" + encodeURIComponent(settings.branch)); return; }
  catch (error) { if (!(error instanceof GitHubRunnerError) || error.status !== 404) throw error; }
  const base = await githubJson<GitHubBranch>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/branches/" + encodeURIComponent(baseBranch));
  try {
    await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/refs", {
      method: "POST", headers: apiHeaders(settings, true),
      body: JSON.stringify({ ref: "refs/heads/" + settings.branch, sha: base.commit.sha })
    });
  } catch (error) {
    if (!(error instanceof GitHubRunnerError) || error.status !== 422) throw error;
    await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/branches/" + encodeURIComponent(settings.branch));
  }
}

export async function checkAndInitGitHubWorkflow(): Promise<{ login: string; repo: string; defaultBranch: string; workingBranch: string; workflow: "created" | "updated" | "current" }> {
  const settings = await requireSettings();
  const user = await githubJson<GitHubUser>(settings, "/user");
  const repo = await githubJson<GitHubRepo>(settings, "/repos/" + encodeURIComponent(settings.owner) + "/" + encodeURIComponent(settings.repo));
  const existing = await (async (): Promise<GitHubContent | null> => {
    try { return await githubJson<GitHubContent>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/contents/" + WORKFLOW_PATH + "?ref=" + encodeURIComponent(repo.default_branch)); }
    catch (error) { if (error instanceof GitHubRunnerError && error.status === 404) return null; throw error; }
  })();
  const current = existing ? base64ToUtf8(existing.content).replace(/\r\n/g, "\n") : null;
  let workflow: "created" | "updated" | "current" = "current";
  if (current !== CLOUD_RUNNER_WORKFLOW) {
    const body: Record<string, string> = {
      message: existing ? "chore: update COS Cloud Runner workflow" : "chore: add COS Cloud Runner workflow",
      content: bytesToBase64(new TextEncoder().encode(CLOUD_RUNNER_WORKFLOW)),
      branch: repo.default_branch
    };
    if (existing) body.sha = existing.sha;
    await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/contents/" + WORKFLOW_PATH, {
      method: "PUT", headers: apiHeaders(settings, true), body: JSON.stringify(body)
    });
    workflow = existing ? "updated" : "created";
  }
  await ensureWorkingBranch(settings, repo.default_branch);
  return { login: user.login, repo: repo.full_name, defaultBranch: repo.default_branch, workingBranch: settings.branch, workflow };
}

async function readGitignore(): Promise<string> {
  return await fileExists(".gitignore") ? await readTextFile(".gitignore") : "";
}

async function readLocalFileMetadata(gitignore: string): Promise<TreeFile[]> {
  const files = await listProjectFiles(50_000, 24);
  if (files.length >= 50_000 || files.some(entry => entry.kind === "directory" && entry.path.split("/").length >= 24)) {
    throw new Error("The local project listing reached its safety limit; refusing a potentially incomplete or destructive sync.");
  }
  const local: TreeFile[] = [];
  for (const entry of files) {
    if (entry.kind !== "file" || isIgnoredPath(entry.path, gitignore)) continue;
    if ((entry.size ?? 0) > MAX_SYNC_FILE_BYTES) throw new Error("File exceeds the 50 MiB Cloud Runner sync limit: " + entry.path);
    local.push({ path: entry.path, sha: await gitBlobSha(await readFileBytes(entry.path)), type: "blob", mode: "100644" });
  }
  return local;
}

async function uploadBlob(settings: GitHubRunnerSettings, path: string): Promise<{ path: string; sha: string }> {
  const bytes = await readFileBytes(path);
  if (bytes.byteLength > MAX_SYNC_FILE_BYTES) throw new Error("File exceeds the 50 MiB Cloud Runner sync limit: " + path);
  const blob = await githubJson<{ sha: string }>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/blobs", {
    method: "POST", headers: new Headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ content: bytesToBase64(bytes), encoding: "base64" })
  });
  return { path, sha: blob.sha };
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) { const index = next++; if (index >= items.length) return; output[index] = await mapper(items[index]!); }
  }));
  return output;
}

export async function syncProjectToGitHub(): Promise<{ changed: boolean; added: number; updated: number; deleted: number; commit: string | null; branch: string }> {
  const settings = await requireSettings();
  const repo = await githubJson<GitHubRepo>(settings, "/repos/" + settings.owner + "/" + settings.repo);
  await ensureWorkingBranch(settings, repo.default_branch);
  const branch = await githubJson<GitHubBranch>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/branches/" + encodeURIComponent(settings.branch));
  const tree = await githubJson<GitHubTree>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/trees/" + branch.commit.commit.tree.sha + "?recursive=1");
  if (tree.truncated) throw new Error("GitHub returned a truncated repository tree; refusing an incomplete or destructive sync.");
  const gitignore = await readGitignore();
  const local = await readLocalFileMetadata(gitignore);
  if (!local.length) throw new Error("The selected folder contains no syncable project files; refusing to delete the remote working branch.");
  const remote = tree.tree.filter(file => file.type === "blob" && !isIgnoredPath(file.path, gitignore));
  const delta = calculateTreeDelta(local, remote);
  const added = delta.updates.filter(path => !remote.some(file => file.path === path)).length;
  const updated = delta.updates.length - added;
  if (!delta.updates.length && !delta.deletions.length) return { changed: false, added: 0, updated: 0, deleted: 0, commit: branch.commit.sha, branch: settings.branch };
  if (delta.updates.length + delta.deletions.length > 2_000) throw new Error("This sync contains more than 2,000 changed files. Split the change into smaller batches.");
  const blobs = await mapConcurrent(delta.updates, 4, path => uploadBlob(settings, path));
  const remoteByPath = new Map(remote.map(file => [file.path, file]));
  const entries: Array<Record<string, unknown>> = blobs.map(blob => ({ path: blob.path, mode: remoteByPath.get(blob.path)?.mode === "100755" ? "100755" : "100644", type: "blob", sha: blob.sha }));
  for (const path of delta.deletions) entries.push({ path, mode: remoteByPath.get(path)?.mode ?? "100644", type: "blob", sha: null });
  const createdTree = await githubJson<{ sha: string }>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/trees", {
    method: "POST", headers: new Headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ base_tree: branch.commit.commit.tree.sha, tree: entries })
  });
  const commit = await githubJson<{ sha: string }>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/commits", {
    method: "POST", headers: new Headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ message: "chore: sync local project via COS Cloud Runner", tree: createdTree.sha, parents: [branch.commit.sha] })
  });
  try {
    await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/git/refs/heads/" + encodeURIComponent(settings.branch), {
      method: "PATCH", headers: new Headers({ "Content-Type": "application/json" }), body: JSON.stringify({ sha: commit.sha, force: false })
    });
  } catch (error) {
    if (error instanceof GitHubRunnerError && error.status === 422) throw new Error("The GitHub working branch changed during sync. Retry to build the delta from the latest commit; no force-push was attempted.");
    throw error;
  }
  return { changed: true, added, updated, deleted: delta.deletions.length, commit: commit.sha, branch: settings.branch };
}

function matchesRunTitle(run: { display_title?: string; run_name?: string; name?: string }, tag: string): boolean {
  return [run.display_title, run.run_name, run.name].some(value => typeof value === "string" && (value === "COS-" + tag || value.includes(tag)));
}
export function matchesWorkflowRunTag(run: { display_title?: string; run_name?: string; name?: string }, tag: string): boolean { return matchesRunTitle(run, tag); }

async function findRun(settings: GitHubRunnerSettings, branch: string, tag: string, createdAfter = 0): Promise<GitHubWorkflowRun | null> {
  const result = await githubJson<GitHubWorkflowRuns>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/workflows/cos-agent-exec.yml/runs?branch=" + encodeURIComponent(branch) + "&event=workflow_dispatch&per_page=100");
  const byTitle = result.workflow_runs.find(run => matchesRunTitle(run, tag));
  if (byTitle) return byTitle;
  const recent = result.workflow_runs.filter(run => !run.created_at || Date.parse(run.created_at) >= createdAfter - 120_000).slice(0, 20);
  for (const run of recent) {
    const jobs = await githubJson<GitHubJobs>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/runs/" + run.id + "/jobs?per_page=100");
    if (jobs.jobs.some(job => job.name.includes(tag))) return run;
  }
  return null;
}
async function getRun(settings: GitHubRunnerSettings, runId: number): Promise<GitHubWorkflowRun> {
  return githubJson<GitHubWorkflowRun>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/runs/" + runId);
}

function stripNoise(value: string): string {
  return value.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r/g, "")
    .replace(/github_pat_[A-Za-z0-9_]+|gh[pousr]_[A-Za-z0-9_]+/g, "[redacted]")
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, "$1[redacted]");
}

export function trimActionLogs(value: string, maxLines = 180, maxChars = 20_000): string {
  const lines = stripNoise(value).split("\n").map(line => line.trimEnd()).filter(line =>
    !/^(##\[(group|endgroup|command|debug|notice)\]|Current runner version:|Runner Image:|Prepare all required actions|Download action repository|Post Run actions\/|Cleaning up orphan processes|Complete job$)/i.test(line)
  );
  let output: string;
  if (lines.length <= maxLines) output = lines.join("\n").trim();
  else {
    const selected = new Set<number>();
    for (let i = Math.max(0, lines.length - Math.max(1, maxLines - 24)); i < lines.length; i++) selected.add(i);
    const errors = lines.map((line, index) => /(^|[\s:])(error|failed|failure|exception|fatal|denied)([\s:]|$)/i.test(line) ? index : -1).filter(index => index >= 0).slice(-4);
    for (const index of errors) for (let i = Math.max(0, index - 2); i <= Math.min(lines.length - 1, index + 2); i++) selected.add(i);
    let indexes = Array.from(selected).sort((a, b) => a - b);
    if (indexes.length > maxLines) {
      const errorIndexes = new Set(errors);
      indexes = indexes.filter(index => errorIndexes.has(index) || index >= lines.length - (maxLines - errorIndexes.size)).slice(-maxLines);
    }
    const omitted = lines.length - indexes.length;
    output = (omitted ? "[… " + omitted + " earlier log lines omitted …]\n" : "") + indexes.map(index => lines[index]).join("\n");
  }
  if (output.length <= maxChars) return output;
  const errorContext = lines.filter(line => /(^|[\s:])(error|failed|failure|exception|fatal|denied)([\s:]|$)/i.test(line)).slice(-4).join("\n").slice(-2_500);
  const prefix = "[… earlier log text omitted …]\n" + (errorContext ? "[error context]\n" + errorContext + "\n\n" : "");
  return prefix + output.slice(-(maxChars - prefix.length));
}

function escapeRegex(value: string): string { return value.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"); }
export function extractTaggedRunOutput(value: string, tag: string, maxLines = 180): { logs: string; exitStatus: number | null } {
  const beginMarker = "COS_RUN_BEGIN:" + tag;
  const beginAt = value.indexOf(beginMarker);
  const endPattern = new RegExp("COS_RUN_END:" + escapeRegex(tag) + ":(\\d+)");
  if (beginAt >= 0) {
    const lineEnd = value.indexOf("\n", beginAt);
    const bodyStart = lineEnd < 0 ? beginAt + beginMarker.length : lineEnd + 1;
    const end = endPattern.exec(value.slice(bodyStart));
    if (end) return { logs: trimActionLogs(value.slice(bodyStart, bodyStart + end.index), maxLines), exitStatus: Number(end[1]) };
  }
  return { logs: trimActionLogs(value, maxLines), exitStatus: null };
}

async function readJobLogs(settings: GitHubRunnerSettings, runId: number, tag: string, conclusion: string | null): Promise<{ logs: string; exitStatus: number }> {
  try {
    const jobs = await githubJson<GitHubJobs>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/runs/" + runId + "/jobs?per_page=100");
    const job = jobs.jobs.find(item => item.name.includes(tag)) ?? jobs.jobs.find(item => item.status === "completed");
    if (!job) return { logs: "GitHub Actions completed without a command job log.", exitStatus: conclusion === "success" ? 0 : 1 };
    const archive = await githubBytes(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/jobs/" + job.id + "/logs");
    if (archive.byteLength > 100 * 1024 * 1024) throw new Error("Actions log archive exceeds the 100 MiB safety limit.");
    const entries = unzipSync(archive);
    const textFiles = Object.entries(entries).filter(([name]) => name.toLowerCase().endsWith(".txt"));
    const tagged = textFiles.find(([, bytes]) => strFromU8(bytes).includes("COS_RUN_BEGIN:" + tag));
    const fallback = textFiles.find(([name]) => name.toLowerCase().includes("execute command")) ?? textFiles[0];
    const raw = strFromU8((tagged ?? fallback)?.[1] ?? new Uint8Array());
    const parsed = extractTaggedRunOutput(raw, tag);
    return { logs: parsed.logs || "No command output was captured. Check the GitHub Actions job logs.", exitStatus: parsed.exitStatus ?? (conclusion === "success" ? 0 : 1) };
  } catch (error) {
    return { logs: "Unable to download job logs: " + (error instanceof Error ? error.message : String(error)), exitStatus: conclusion === "success" ? 0 : 1 };
  }
}

function artifactDestination(pattern: string): string {
  return pattern.replace(/\\/g, "/").replace(/\/+$/, "").replace(/(?:\/)?(?:\*\*|\*|\?).*$/, "").replace(/\/+$/, "");
}
function safeArchivePath(path: string): string | null {
  const normalized = path.replace(/\\/g, "/");
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split("/");
  if (parts.some(part => part === ".." || part === "." || !part)) return null;
  return parts.join("/");
}
export function mapArtifactEntries(paths: string[], destination: string): Array<{ archivePath: string; localPath: string }> {
  const safePaths = paths.map(safeArchivePath).filter((path): path is string => Boolean(path));
  const dest = artifactDestination(destination);
  const basename = dest.split("/").filter(Boolean).at(-1) ?? "";
  const alreadyPrefixed = Boolean(dest) && safePaths.length > 0 && safePaths.every(path => path.startsWith(dest + "/"));
  const basenamePrefixed = Boolean(basename) && safePaths.length > 0 && safePaths.every(path => path.startsWith(basename + "/"));
  return safePaths.map(path => {
    let relative = path;
    if (alreadyPrefixed) relative = path.slice(dest.length + 1);
    else if (basenamePrefixed) relative = path.slice(basename.length + 1);
    return { archivePath: path, localPath: dest ? dest + "/" + relative : relative };
  });
}

async function pullArtifact(settings: GitHubRunnerSettings, runId: number, tag: string, destination: string): Promise<{ downloaded: boolean; files: string[]; warning?: string }> {
  try {
    const response = await githubJson<GitHubArtifacts>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/runs/" + runId + "/artifacts?per_page=100");
    const artifact = response.artifacts.find(item => item.name === "cos-build-" + tag && !item.expired);
    if (!artifact) return { downloaded: false, files: [], warning: "The run did not publish a downloadable artifact." };
    const zip = await githubBytes(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/artifacts/" + artifact.id + "/zip");
    if (zip.byteLength > 200 * 1024 * 1024) throw new Error("Build artifact archive exceeds the 200 MiB safety limit.");
    const files = unzipSync(zip);
    const paths = Object.keys(files).filter(path => !path.endsWith("/"));
    const totalBytes = paths.reduce((sum, path) => sum + (files[path]?.byteLength ?? 0), 0);
    if (paths.length > 5_000 || totalBytes > 500 * 1024 * 1024) throw new Error("Build artifact exceeds the extraction safety limits.");
    const mappings = mapArtifactEntries(paths, destination);
    const written: string[] = [];
    for (const mapping of mappings) {
      const bytes = files[mapping.archivePath];
      if (!bytes) continue;
      await writeFileBytes(mapping.localPath, bytes);
      written.push(mapping.localPath);
    }
    return { downloaded: true, files: written };
  } catch (error) {
    return { downloaded: false, files: [], warning: error instanceof Error ? error.message : String(error) };
  }
}

async function waitForRun(settings: GitHubRunnerSettings, record: CloudRunRecord): Promise<GitHubWorkflowRun> {
  const started = Date.now();
  while (Date.now() - started < RUN_TIMEOUT_MS) {
    const run = record.runId
      ? await getRun(settings, record.runId)
      : await findRun(settings, record.branch, record.id, record.createdAt);
    if (run) {
      record.runId = run.id;
      record.status = run.status;
      await saveCloudRun(record);
      if (run.status === "completed") return run;
    }
    await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error("Timed out waiting for GitHub Actions run " + record.id + ". The workflow may still be running; check the Actions page.");
}

async function finishRun(settings: GitHubRunnerSettings, record: CloudRunRecord, run: GitHubWorkflowRun): Promise<RemoteRunResult> {
  const output = await readJobLogs(settings, run.id, record.id, run.conclusion);
  const artifact = run.conclusion === "success" && record.artifactPath
    ? await pullArtifact(settings, run.id, record.id, record.artifactPath)
    : { downloaded: false, files: [], ...(record.artifactPath ? { warning: "Artifacts are downloaded only after a successful run." } : {}) };
  const result: RemoteRunResult = {
    run_id_tag: record.id, run_id: run.id, run_url: run.html_url ?? null, status: run.status,
    conclusion: run.conclusion, exit_status: run.conclusion === "success" ? output.exitStatus : (output.exitStatus === 0 ? 1 : output.exitStatus),
    logs: output.logs, sync: record.sync ?? null, artifact
  };
  record.status = "completed";
  record.conclusion = run.conclusion;
  record.result = result;
  record.completedAt = Date.now();
  await saveCloudRun(record);
  return result;
}

export async function executeRemoteCommand(args: Record<string, unknown>, context: RemoteRunContext): Promise<RemoteRunResult> {
  const settings = await requireSettings();
  const command = typeof args.command === "string" ? args.command.trim() : "";
  if (!command || command.length > MAX_COMMAND_CHARS) throw new Error("exec_remote requires a command of 1–16,000 characters.");
  const os = typeof args.os === "string" ? args.os as GitHubRunnerOS : settings.os;
  if (!["ubuntu-latest", "windows-latest", "macos-latest"].includes(os)) throw new Error("Unsupported runner OS.");
  const syncFiles = args.sync_files !== false;
  const artifactPath = typeof args.download_artifact_path === "string" ? args.download_artifact_path.trim() : "";
  if (artifactPath.length > 500 || artifactPath.startsWith("/") || /^[A-Za-z]:/.test(artifactPath) || artifactPath.split(/[\\/]/).includes("..")) throw new Error("download_artifact_path must be a safe project-relative path or glob.");
  const sync = syncFiles ? await syncProjectToGitHub() : null;
  if (!syncFiles) await ensureWorkingBranch(settings);
  const tag = crypto.randomUUID();
  const record: CloudRunRecord = {
    id: tag, owner: settings.owner, repo: settings.repo, branch: settings.branch,
    sessionId: context.sessionId, tabId: context.tabId, callId: context.callId,
    status: "dispatching", runId: null, conclusion: null, artifactPath, sync,
    result: null, delivered: false, createdAt: Date.now(), completedAt: null
  };
  await saveCloudRun(record);
  activePolls.add(tag);
  try {
    await githubJson(settings, "/repos/" + settings.owner + "/" + settings.repo + "/actions/workflows/cos-agent-exec.yml/dispatches", {
      method: "POST", headers: new Headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ ref: settings.branch, inputs: { command, os, artifact_path: artifactPath, run_id_tag: tag } })
    });
    record.status = "queued";
    await saveCloudRun(record);
    const run = await waitForRun(settings, record);
    return await finishRun(settings, record, run);
  } catch (error) {
    if (record.status === "dispatching") record.status = "failed";
    record.error = error instanceof Error ? error.message : String(error);
    await saveCloudRun(record);
    throw error;
  } finally { activePolls.delete(tag); }
}

export async function syncAndMaybeCreatePullRequest(args: Record<string, unknown>): Promise<unknown> {
  const settings = await requireSettings();
  const createPr = args.create_pr === true;
  const repo = createPr ? await githubJson<GitHubRepo>(settings, "/repos/" + settings.owner + "/" + settings.repo) : null;
  if (createPr && settings.branch === repo!.default_branch) throw new Error("Working Branch equals the default branch; choose a separate branch before creating a PR.");
  const sync = await syncProjectToGitHub();
  if (!createPr) return { ...sync, pull_request: null };
  const existing = await githubJson<GitHubPullRequest[]>(settings,
    "/repos/" + settings.owner + "/" + settings.repo + "/pulls?state=open&head=" + encodeURIComponent(settings.owner + ":" + settings.branch) + "&base=" + encodeURIComponent(repo!.default_branch));
  if (existing.length) return { ...sync, pull_request: { number: existing[0]!.number, url: existing[0]!.html_url, reused: true } };
  if (!sync.changed) return { ...sync, pull_request: null, message: "No new changes to propose." };
  const title = typeof args.title === "string" && args.title.trim() ? args.title.trim().slice(0, 200) : "Sync local project from COS Cloud Runner";
  const body = typeof args.body === "string" ? args.body.slice(0, 10_000) : "Changes synchronized from the local project folder through the GitHub Git Data API.";
  const created = await githubJson<GitHubPullRequest>(settings, "/repos/" + settings.owner + "/" + settings.repo + "/pulls", {
    method: "POST", headers: new Headers({ "Content-Type": "application/json" }),
    body: JSON.stringify({ title, body, head: settings.branch, base: repo!.default_branch })
  });
  return { ...sync, pull_request: { number: created.number, url: created.html_url, reused: false } };
}

export async function recoverPendingGitHubRuns(): Promise<CloudRunRecord[]> {
  const allRuns = await listCloudRuns();
  const completed = allRuns.filter(record => record.status === "completed" && !record.delivered && Boolean(record.result) && !activePolls.has(record.id));
  const pending = allRuns.filter(record => ["dispatching", "queued", "in_progress", "requested", "waiting"].includes(record.status) && !activePolls.has(record.id));
  if (!pending.length) return completed;
  let settings: GitHubRunnerSettings;
  try { settings = await requireSettings(); } catch { return completed; }
  for (const record of pending) {
    try {
      const target = { ...settings, owner: record.owner, repo: record.repo };
      const run = record.runId ? await getRun(target, record.runId) : await findRun(target, record.branch, record.id, record.createdAt);
      if (!run) continue;
      record.runId = run.id;
      record.status = run.status;
      await saveCloudRun(record);
      if (run.status !== "completed") continue;
      await finishRun(target, record, run);
      completed.push(record);
    } catch (error) {
      record.error = error instanceof Error ? error.message : String(error);
      await saveCloudRun(record);
    }
  }
  return completed;
}

