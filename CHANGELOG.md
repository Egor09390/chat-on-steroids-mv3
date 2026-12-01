# Changelog

## 0.2.0 — GitHub Actions Cloud Runner

- Added local IndexedDB storage for a Fine-grained GitHub PAT, repository, working branch and runner OS.
- Added Cloud Runner settings UI and GitHub connection/workflow initialization.
- Added a `workflow_dispatch` workflow supporting Ubuntu, Windows and macOS runners, command execution, unique run tags and artifact upload.
- Added GitHub Git Data API delta sync (blobs → tree → commit → fast-forward ref update), `.gitignore` handling and safe exclusions.
- Added `exec_remote` and `git_sync` tools, Actions run polling, restart recovery, bounded log extraction and ZIP artifact download into the local project folder.
- Added optional pull-request creation and reuse.
- Added tests for Git delta calculation, ignore rules, XML tool parsing, log trimming, run-tag matching, artifact path safety and workflow-template parity.

## 0.1.0 — Initial MV3 port

- Added the standalone Chrome Manifest V3 shell and full-page options interface.
- Ported session state, local file access, patch application, Goal/Loop, tab workers and handoff flow.
- Removed desktop-only runtime and connector setup surfaces.
