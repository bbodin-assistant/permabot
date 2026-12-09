# Permabot

Permabot is a local-first VS Code coding assistant. It connects directly to an OpenAI Chat Completions-compatible server and requires approval before applying file changes or running shell commands.

## Development

Requirements: Node.js 20+, npm, and Visual Studio Code 1.90+.

```sh
npm install
npm run compile
```

Open this repository in VS Code. Permabot automatically reveals its Activity Bar view on startup by default (`permabot.autoOpen`). Disable that setting if you prefer to open it manually.

Use the **…** action in the Permabot view title to open the actions menu, then choose **Settings** or **Check for Updates**. Settings creates or edits `.permabot/config.json` in a visual form with a live JSON preview. The model selector is populated from `/v1/models`; the Refresh control beside Base URL reloads models from the current field value without saving first. The Base URL field is initialized from `.permabot/config.json`, falling back to the VS Code `permabot.baseUrl` setting. Selecting a model fetches metadata from `/api/show` (or `/v1/models/{id}`) and displays architecture, context length, family, parameter size, quantization, format, advertised capabilities, supported API parameters, and reasoning support when reported. Context-window size is read-only model metadata, not a configurable setting. Reasoning effort is enabled only when the model explicitly advertises support. You can alternatively create the file with **Permabot: Create Configuration**:

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://localhost:8000/v1",
  "apiKeyEnv": "PERMABOT_API_KEY",
  "model": "your-model-id",
  "temperature": 0.2,
  "maxTokens": 8192,
  "requestTimeoutMs": 120000,
  "reasoningEffort": "high"
}
```

Set the API key in the environment variable named by `apiKeyEnv`; the key is not stored in the configuration file. `requestTimeoutMs` is the maximum duration for a complete streamed model request. If the server stalls past this limit, Permabot aborts the request and retries it once; a second timeout is reported. Use **Cancel** in chat or **Permabot: Cancel Current Request** from the Command Palette to stop the active request. Settings can be opened beside the chat while a request is running. Reasoning effort defaults to `high`, but is selectable and sent only for models that explicitly advertise reasoning support. Permabot inspects model metadata before its first request and does not infer support from model names. If rejected, Permabot retries using the server default and reports that it could not enforce the requested level.

## End-to-end test

The deterministic VS Code integration test starts a local mock model server and asks Permabot to create and run a Fibonacci program:

```sh
npm run compile
npm --prefix tests/e2e install
npm --prefix tests/e2e test
```

The test verifies streamed reasoning/final output, approval-gated file creation, approval-gated command execution, and separate terminal output. GitHub Actions runs this scenario on pushes to `main` and pull requests.

## Current prototype

At the beginning of the first conversation, Permabot runs a self-check and presents one concise chat entry summarizing the OS, workspace, available local commands, configured model, reasoning support, maximum context window when available, and chat/streaming/tool compatibility. Individual probe results remain in structured audit records rather than flooding the chat. If the server rejects API tools, Permabot switches to its local text-command protocol.

Chat sessions are persisted per VS Code workspace, can be created, renamed, switched, and deleted, and display local timestamps for each message. The activity transcript records workspace reads/listings/searches, tool calls, model requests, self-check subprocesses, file approvals, and command lifecycle events. Shell output is separated into stdout and stderr. A command is only reported as completed when the spawned process exits with code 0; a model claim is not execution evidence. Ordinary conversational prompts are prevented from invoking workspace tools. Assistant text is streamed incrementally; provider-supplied thinking appears live in an expanded Model notes section and collapses when the final answer begins. Each model request is retained in a timestamped expandable transcript block showing the exact JSON request body, endpoint, and headers with authorization redacted. Tool payloads are validated before dispatch; malformed text-protocol responses trigger at most one audited format-correction retry and never execute as-is. See [SPEC.md](SPEC.md) for the MVP contract.


## Updates without the Marketplace

Permabot checks the public GitHub Releases page for a newer stable version at startup. It asks before installing an update; it does not install or reload VS Code without confirmation. Use **Permabot: Check for Updates** to check manually, or set `permabot.updates.enabled` to `false` to disable automatic checks.

To publish an update, increment the `version` in `package.json`, commit and push, then create and push a matching tag (for example, `v0.1.1`). The **Release Permabot VSIX** workflow packages the extension and attaches the `.vsix` file to a public GitHub Release. No Marketplace account or token is used.


# Source architecture

The extension host is the composition root. Feature logic is split by responsibility:

- `config/config.ts`: configuration contract and defaults.
- `agent/tools.ts`: model tool schemas and system prompt for native and text-protocol modes.
- `llm/`: provider transport and streaming helpers (including tool capability detection and text protocol parsing).
- `workspace/files.ts`: workspace-scoped file listing, reading, search, path validation, and ignore handling. `workspace/diff.ts`: pure unified-diff and content-hash utilities.
- `webview/html.ts`: chat, settings, and terminal webview document rendering. `package.json` contributes all connection and generation defaults to VS Code Settings; these values seed `.permabot/config.json`.
- `types.ts`: shared agent, approval, transcript, and terminal data contracts.
- `extension.ts`: VS Code activation, dependency wiring, and lifecycle orchestration.

This layout follows the responsibility boundaries in `SPEC.md` and avoids putting UI templates, agent schemas, and pure workspace utilities in the activation module.
