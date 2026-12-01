# Chat On Steroids — MV3

A local-first Chrome Manifest V3 extension that orchestrates ordinary `https://chatgpt.com/` conversations from a full-page options interface. The original Chat On Steroids renderer layout is adapted to browser-native storage and File System Access.

## Features

- MV3 service worker, offscreen document, dedicated filesystem worker and IndexedDB persistence.
- Goal and Loop modes, parallel ChatGPT-tab agents, and Compact & Resume.
- Local project tools: `list_files`, `read_file`, `write_file` and `apply_patch`.
- **Cloud Runner (v0.2.0):** GitHub Git Data API delta sync, GitHub Actions command execution on Ubuntu/Windows/macOS hosted runners, bounded job logs, ZIP artifact extraction and optional pull-request creation.
- No Electron runtime, local HTTP server, local `git`, PTY, terminal executable or `.exe` is installed on the host.

## Build

Node.js 22.12+ is required.

```bash
corepack pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm package
```

The build output is written to `dist/`. The package command creates `chat-on-steroids-mv3.zip` containing the loadable extension.

## Install in Chrome

1. Download and extract `chat-on-steroids-mv3.zip` from the [latest GitHub release](https://github.com/Egor09390/chat-on-steroids-mv3/releases).
2. Open `chrome://extensions`, enable **Developer mode**, and choose **Load unpacked**.
3. Select the extracted directory containing `manifest.json`.
4. Open **Project**, select the project folder and grant read/write access.
5. Open a standard ChatGPT tab and start a task.

## Configure Cloud Runner

1. Create a GitHub Fine-grained PAT scoped only to the target repository.
2. Grant **Contents: Read and write**, **Actions: Read and write**, and **Workflows: Read and write**.
3. In the extension, open **Cloud Runner**, enter the token, `Owner/Repo`, working branch (default `ai-sandbox`) and default runner OS.
4. Select **Check Connection & Init Workflow**. The extension validates `/user` and repository access, creates or updates `.github/workflows/cos-agent-exec.yml`, and creates the working branch from the repository's default branch if it does not exist.

The PAT is stored in the browser's local IndexedDB. It is not inserted into chat prompts, tool arguments, runner environment variables or command logs. Leaving the token field blank preserves the saved token; **Remove token** clears it.

**GitHub requirement:** a `workflow_dispatch` workflow must exist on the repository's default branch before it can be dispatched. Initialization therefore adds or updates this single workflow file on the default branch. Project sync commits and command runs use the separate working branch (default `ai-sandbox`), not `main`.

## Cloud Runner tools

The assistant can emit the following tool calls in an ordinary ChatGPT chat:

```xml
<tool_call name="exec_remote">
{"command":"pnpm test && pnpm build","os":"ubuntu-latest","sync_files":true,"download_artifact_path":"dist/**"}
</tool_call>

<tool_call name="git_sync">
{"create_pr":true,"title":"Cloud Runner changes"}
</tool_call>
```

`exec_remote` syncs changed local files by comparing Git blob SHA-1 hashes against the selected branch, then creates one Git Data API tree/commit/ref update. It dispatches the workflow with a UUID `run_id_tag`, polls for that exact run, retrieves its job log archive, extracts only the tagged command output, and returns the exit status plus a bounded log excerpt. Successful artifacts are downloaded and safely extracted into the selected project folder. `sync_files:false` skips the local delta upload but still ensures the working branch exists.

`git_sync` commits the current local delta to the working branch. Set `create_pr:true` to open a pull request to the repository default branch; an existing open PR for that branch is reused.

The sync honors `.gitignore` and always excludes `.git`, `node_modules`, `dist`, `coverage`, `.vite`, common `.env` files, npm auth files and private-key files. A truncated GitHub tree or incomplete local file listing aborts sync rather than risking mass deletion. Ref updates are fast-forward only; the extension never force-pushes. Artifact ZIP paths are checked against traversal, and logs are capped by both line count and character count.

The extension requests HTTPS host access for GitHub API calls and signed redirect hosts used by Actions logs and artifacts. Chrome match patterns `https://*://*` and `https://objects://*` are invalid; the manifest uses the valid `https://*/*` pattern to allow HTTPS redirects.

## Runtime and persistence

- The service worker owns tab routing, session state, tool dispatch and Chrome alarm recovery.
- The offscreen document owns a dedicated worker for local file operations and Cloud Runner polling (4-second interval); a one-minute Chrome alarm recovers pending runs if extension workers restart.
- IndexedDB stores sessions, event history, project directory handles, Cloud Runner settings and durable run records.
- The ChatGPT tab must remain open and signed in for generation to continue. GitHub-hosted command execution itself does not require a local terminal process.

## Security notes

- The user explicitly selects the local project folder; file paths are constrained to that directory.
- Cloud Runner commands execute on GitHub-hosted runners with the permissions granted to the workflow and repository token. Review commands before running them.
- The PAT remains local to the extension. It is used only for GitHub API requests and is never passed to the Actions command.
- Project files and tool results sent to the assistant are part of the ChatGPT conversation. Do not expose files you are not comfortable sharing with the ChatGPT service.

## Known limitations

- ChatGPT's DOM is not a stable public API; changes to its composer or generation selectors may require updates to `src/content/chat-driver.ts`.
- Cloud Runner requires a configured GitHub repository, an appropriately scoped Fine-grained PAT, and GitHub-hosted Actions minutes.
- Git Data API sync is capped at 2,000 changed files per atomic commit and 50 MiB per file. Artifacts are capped at 200 MiB compressed / 500 MiB extracted.
- The first v0.2.0 release is validated by TypeScript, unit tests, production build, package integrity and GitHub Actions CI. A live Chrome end-to-end test with a user's PAT is not performed by CI.

## Development checks

```bash
pnpm typecheck
pnpm test
pnpm build
```
