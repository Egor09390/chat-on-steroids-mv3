# Chat On Steroids — MV3

A local-first Chrome extension that orchestrates ordinary `https://chatgpt.com/` conversations from a full-page options interface. The options page retains the original Chat On Steroids renderer layout and styling, adapted to browser-native storage and file access.

## What is included

- Manifest V3 service worker and an offscreen document.
- Original options-page GUI, with desktop-only and connector-only surfaces removed.
- Content script restricted to `https://chatgpt.com/*`.
- IndexedDB persistence for sessions, event history, workers and directory handles.
- Goal and Loop run modes.
- Parallel agents, each in its own ordinary ChatGPT tab (default maximum: four).
- Compact & Resume using a model-generated handoff block.
- Local file tools: `list_files`, `read_file`, `write_file`, and `apply_patch`.
- No Electron runtime, local HTTP server, WebSocket bridge, shell execution or remote tool tunnel.

## Build

Node.js 22.12+ is required.

```bash
corepack pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm package
```

The build output is written to `dist/`. The package command also creates `chat-on-steroids-mv3.zip` containing the loadable extension.

## Install in Chrome

1. Download and extract `chat-on-steroids-mv3.zip` from the latest GitHub release.
2. Open `chrome://extensions`.
3. Enable Chrome's **Developer mode** and choose **Load unpacked**.
4. Select the extracted extension directory (the directory containing `manifest.json`).
5. Click the extension toolbar icon. It opens or focuses the full-page options interface; there is no popup.
6. Open **Project**, choose the folder to expose to local file tools, and grant the requested access.
7. Open a standard ChatGPT tab and send a task from the options-page composer.

## Local tool protocol

The extension injects a compact contract into the first task message. A tool call must be emitted as a standalone block outside Markdown fences:

```xml
<cos:call id="read-1" name="read_file">
{"path":"src/index.ts"}
</cos:call>
```

The extension accepts only the allowlisted tools in `src/shared/protocol.ts`. Tool arguments are JSON objects. The file tools operate only below the directory handle explicitly selected by the user. Absolute paths, parent traversal, shell commands, arbitrary code execution and network access are rejected or unavailable.

The patch harness supports add, update and delete operations with exact context hunks. Text file reads and writes are limited to 2 MiB per file. A failed multi-file patch attempts to restore already-written files.

## Runtime and persistence

- The service worker owns tab routing, run state, tool dispatch and alarms.
- The offscreen document owns the filesystem bridge and a dedicated Web Worker.
- IndexedDB is the durable source of truth; the extension does not depend on a continuously running service worker.
- A periodic alarm checks running sessions and marks sessions whose tabs were closed.
- ChatGPT tabs must remain open and signed in for generation to continue. The offscreen document is not a guarantee that Chrome will keep a service worker alive indefinitely.

## Security and privacy

- Host access is restricted to `https://chatgpt.com/*`.
- The user explicitly selects the project directory. File paths are normalized and traversal outside that directory is blocked.
- Only the fixed local tool allowlist is executable. There is no shell or arbitrary JavaScript tool.
- Tool calls and file contents are sent through the ChatGPT conversation. Do not expose sensitive project files unless you are comfortable sharing their contents with the ChatGPT service.
- Review model-generated patches and file changes before relying on them.

## Known limitations

- ChatGPT's DOM is not a stable public API. If its composer, message-role or generation-state selectors change, the driver in `src/content/chat-driver.ts` may need an update.
- Tool execution depends on the model following the XML contract. Malformed or fenced blocks are ignored.
- Goal and Loop continuation depends on the model returning the required `<cos:goal>` control block.
- Compact & Resume depends on the model returning a valid `<cos:handoff>` block.
- The options page does not provide shell, terminal, screen-control or arbitrary network capabilities.

## Development checks

```bash
pnpm typecheck
pnpm test
pnpm build
```

The tests cover the tool-call parser and the browser patch harness. Build output is intentionally excluded from Git; CI builds the extension from source.
