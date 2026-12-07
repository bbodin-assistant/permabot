# Permabot — Product & Technical Specification

**Status:** MVP specification  
**Repository:** `bbodin-assistant/permabot`  
**Target:** Visual Studio Code extension  
**Scope:** Chat-first local coding agent

## 1. Product goal

Permabot is a lightweight VS Code coding assistant backed by a user-configured, OpenAI-compatible LLM server.

The first release is deliberately narrow:

- Provide one chat tab inside VS Code.
- Send user prompts to the configured LLM and stream responses.
- Give the agent read access to the current workspace.
- Let the agent propose file changes and shell commands.
- Require explicit user approval before applying any file change or executing any command.
- Show proposed file diffs and command execution output in distinct UI areas.

Permabot is not intended to reproduce the full feature set of Copilot, Cline, or other general-purpose coding agents.

## 2. MVP principles

1. **Small surface area:** one chat view; no autocomplete, inline completions, or separate planning interface.
2. **Local-first:** connect directly to an OpenAI-compatible endpoint. No mandatory hosted service.
3. **Human-in-the-loop:** the model may propose actions, but it cannot write files or execute commands directly.
4. **Transparent execution:** every proposed change and command is visible before approval; command output is visible after approval.
5. **Workspace-scoped:** file operations are restricted to the active VS Code workspace by default.

## 3. User experience

### 3.1 Chat tab

- Register a Permabot activity-bar or sidebar view titled **Permabot**.
- The view contains a conversation transcript, a prompt input, and a Send action.
- Enter sends the prompt; Shift+Enter inserts a newline.
- Disable duplicate submissions while a request is being started, but allow the user to cancel an active generation.
- Stream the response into the transcript.
- Preserve the conversation for the lifetime of the view. Durable conversation persistence is out of scope for the first MVP.
- Display connection, configuration, and model errors in the chat view with actionable messages.

### 3.2 Thinking and final response presentation

The transcript distinguishes two kinds of streamed content:

- **Thinking/status content:** render in a muted light-grey style, visually subordinate to the answer.
- **Final assistant response:** render in the normal foreground text style.

The API adapter may consume provider-emitted reasoning fields when the server explicitly returns them (for example, a reasoning or reasoning-content delta). It must not infer or fabricate thinking text. If the provider does not expose a separate reasoning field, show a small neutral activity indicator such as “Thinking…” while the request is active.

The final answer is rendered as Markdown, including code blocks and lists. Thinking/status content is not merged into the final answer.

### 3.3 Proposed file changes

When the model proposes file edits:

- Do not write to the workspace immediately.
- Display a **Pending changes** section in the chat view.
- Show one entry per affected file, with path, change type (create/update/delete), and a unified diff.
- Let the user inspect each diff.
- Provide **Accept** and **Reject** actions per file, plus **Accept all** and **Reject all** for the pending batch.
- Apply only accepted changes.
- For an accepted update, verify that the on-disk file still matches the version used to create the diff. If it changed in the meantime, refuse to overwrite it and ask the agent to regenerate the proposal.
- After applying a change, report success or failure in the transcript.
- A rejected change must not alter the workspace.

For the MVP, edits are whole-file proposed contents represented as diffs. More sophisticated patch hunks and partial-line acceptance can be added later.

### 3.4 Proposed commands and terminal output

When the model proposes a shell command:

- Do not execute it automatically.
- Display the command, working directory, and a short model-provided explanation in a **Pending commands** section.
- Require an explicit **Run** approval. Also provide **Reject**.
- Execute only the exact command the user approved.
- Show stdout, stderr, exit code, and running/completed/failed status in a dedicated **Permabot Terminal** area, visually separate from the chat transcript and file diffs.
- Stream output while the command runs.
- Provide a way to stop a running command.
- Run commands with the active workspace folder as the default working directory.
- If no workspace is open, do not offer workspace file or command tools.

Commands are approved individually. There is no blanket “always allow” mode in the MVP.

## 4. Configuration

### 4.1 Configuration file

Use a workspace-level JSON configuration file:

`.permabot/config.json`

The extension should provide a command to create this file from a template if it does not exist. Invalid or missing configuration must produce a clear error and instructions; do not silently substitute an unrelated endpoint.

Example:

```json
{
  "provider": "openai-compatible",
  "baseUrl": "http://localhost:8000/v1",
  "apiKeyEnv": "PERMABOT_API_KEY",
  "model": "your-model-id",
  "temperature": 0.2,
  "maxTokens": 8192,
  "requestTimeoutMs": 120000
}
```

Configuration fields:

| Field | Required | Description |
|---|---:|---|
| `provider` | Yes | Initially only `openai-compatible` |
| `baseUrl` | Yes | API base URL, normally ending in `/v1` |
| `apiKeyEnv` | No | Environment variable containing the API key |
| `model` | Yes | Exact model identifier exposed by the server |
| `temperature` | No | Sampling temperature |
| `maxTokens` | No | Maximum response tokens, if supported |
| `requestTimeoutMs` | No | Request timeout |

The API key must not be stored in the JSON file, included in prompts, logged, or committed. If authentication is required, resolve it from the named environment variable. An absent key means no Authorization header is sent.

The extension should validate the configuration at startup and expose a **Permabot: Open Configuration** command. The configuration file is workspace-specific; do not silently create or modify it in the user's repository without an explicit user action.

### 4.2 Endpoint behavior

- Use the OpenAI Chat Completions-compatible endpoint: `POST {baseUrl}/chat/completions`.
- Use streaming responses (`stream: true`).
- Send the configured model identifier.
- Use native tool/function calling for agent actions.
- Parse standard streamed content deltas and tool-call deltas.
- Support provider-specific reasoning deltas only when explicitly returned.
- Surface unsupported tool calling, HTTP errors, malformed responses, and timeouts clearly.
- Do not assume that every API described as OpenAI-compatible implements tool calling correctly.

## 5. Agent behavior

### 5.1 Agent loop

The agent runtime performs a bounded tool-calling loop:

1. Add the user prompt to the conversation.
2. Send conversation messages and the available tool definitions to the configured model.
3. Stream assistant text and any provider-emitted thinking/status field to the UI.
4. If the model requests a tool, validate its name and arguments.
5. Execute read-only tools directly; convert write and command tools into pending approval items.
6. Return tool results to the model after read-only execution or after the user approves/rejects a pending action.
7. Continue until the model returns a final answer, the user cancels, or a configured iteration limit is reached.

The runtime must have a finite maximum number of tool-call rounds per user turn to prevent runaway loops. Cancellation must abort the active HTTP request and any cancellable running command.

### 5.2 Initial tool set

| Tool | Access | Behavior |
|---|---|---|
| `list_files` | Read | List workspace files, respecting ignore rules |
| `read_file` | Read | Read a text file inside the workspace |
| `search_files` | Read | Search filenames and text in the workspace |
| `propose_file_change` | Approval required | Submit a create/update/delete proposal; never write directly |
| `propose_command` | Approval required | Submit a command for user approval; never execute directly |

Tool definitions must be explicit and typed. Validate all model-supplied arguments at runtime; never trust the model's JSON merely because it matches the declared tool schema.

### 5.3 Workspace boundaries

- Resolve all file paths against the active workspace root.
- Reject absolute paths and paths that resolve outside the workspace.
- Resolve symbolic links before access checks so a symlink cannot escape the workspace.
- Respect common ignore sources such as `.gitignore` and exclude dependency/build directories by default.
- Do not read binary files as text.
- Set a configurable or documented maximum file size and truncate search/read results with an explicit notice.
- Do not access files outside the workspace in the MVP.

## 6. File-change lifecycle

A file-change proposal contains:

- Unique proposal ID.
- Relative workspace path.
- Operation: create, update, or delete.
- Original content/hash where applicable.
- Proposed new content where applicable.
- Generated unified diff.
- Status: pending, accepted, rejected, applied, or failed.

Approval flow:

1. Validate the path and operation.
2. Read the current file and calculate a content hash.
3. Generate and display the diff.
4. Wait for user approval.
5. Re-check the current file hash.
6. Apply the operation only if the hash is unchanged.
7. Mark the proposal applied and report the result.

For a new file, fail if the path already exists at approval time. For deletion, show the full deletion diff and require approval. Never silently overwrite a conflicting file.

## 7. Command lifecycle and execution

A command proposal contains:

- Unique proposal ID.
- Exact command string.
- Working directory.
- Explanation.
- Status: pending, approved/running, rejected, completed, failed, or cancelled.

Approval flow:

1. Validate the working directory is inside the active workspace.
2. Render the exact command and directory.
3. Wait for the user to press **Run**.
4. Execute the approved command without modifying it.
5. Stream stdout and stderr into the dedicated Permabot Terminal area.
6. Record exit code and final status.

Use a process API that permits streaming output and cancellation. Do not interpolate untrusted model arguments into a different command after approval. Do not execute commands as a side effect of rendering a proposal or receiving a tool call.

## 8. Suggested architecture

Keep the extension small and separate UI concerns from agent execution.

- **Extension host:** activation, commands, workspace access, configuration, process lifecycle, and VS Code integration.
- **Chat webview:** transcript, prompt input, thinking/final styling, pending diffs, approvals, and terminal output display.
- **LLM client:** OpenAI-compatible HTTP client, streaming parser, cancellation, and error normalization.
- **Agent runtime:** conversation state, tool schemas, tool-call loop, iteration limits, and tool-result handling.
- **Workspace tools:** safe file listing, reading, and search.
- **Approval manager:** pending file changes and command proposals; applies/executes only after explicit user action.
- **Diff service:** unified diff generation and stale-file conflict detection.
- **Command runner:** process spawning, output streaming, exit status, and cancellation.

Suggested source layout (adapt to the repository conventions if they are introduced later):

```text
src/
  extension.ts
  config/
    config.ts
  llm/
    client.ts
    streaming.ts
  agent/
    runtime.ts
    messages.ts
    tools.ts
  workspace/
    files.ts
    search.ts
    diff.ts
  approvals/
    changes.ts
    commands.ts
  terminal/
    runner.ts
  webview/
    panel.ts
    messages.ts
    ui/
      ...
`.permabot/
  config.json
`

## 9. Non-functional requirements

- TypeScript with strict type checking.
- No mandatory external backend; the extension communicates directly with the configured LLM endpoint.
- No telemetry or prompt/content upload to a third party.
- Do not log API keys, full prompts, file contents, or command output by default.
- Stream responses and command output rather than waiting for completion.
- Handle network errors, server disconnects, malformed tool calls, user cancellation, and extension deactivation.
- Keep the UI responsive during model requests and command execution.
- Make approval state explicit and visually distinguish pending, accepted, rejected, and failed actions.

## 10. MVP acceptance criteria

The MVP is complete when all of the following are true:

1. The extension can be installed/launched in VS Code and opens a Permabot chat tab.
2. The user can configure a local OpenAI-compatible server using `.permabot/config.json`.
3. A prompt is sent to the configured model and the answer streams into the chat.
4. Provider-emitted thinking/status text is visually muted; final response text uses normal foreground styling.
5. The agent can list, search, and read files in the active workspace.
6. The agent can propose multiple file changes; each diff is visible before application.
7. No file is created, modified, or deleted until the user approves the relevant proposal.
8. The extension detects a file changed after its proposal and refuses to overwrite it.
9. The agent can propose a shell command; it is not run until the user explicitly approves it.
10. Approved command output is streamed into a separate Permabot Terminal area.
11. The user can reject a proposed file change or command without side effects.
12. The user can cancel an active model request and stop a running command.
13. Configuration, network, model, and tool errors are visible and understandable.

## 11. Explicitly out of scope for the MVP

- Inline code completion and autocomplete.
- Automatic edits without approval.
- Automatic command execution or persistent command allowlists.
- Multi-agent orchestration and subagents.
- MCP integration.
- Embeddings, vector databases, and RAG.
- Cloud accounts, hosted proxy services, and synchronization.
- Cross-editor support.
- Long-term conversation history and agent memory.
- Image, audio, and multimodal input.
- Advanced code indexing or language-server integration.

## 12. Implementation sequence

1. Establish the VS Code extension scaffold and register the Permabot chat view.
2. Add configuration loading, validation, and the OpenAI-compatible streaming client.
3. Implement chat rendering with separate muted thinking/status and normal final-answer styles.
4. Implement safe workspace read/list/search tools and the bounded agent loop.
5. Implement file-change proposals, unified diffs, approval/rejection, and conflict detection.
6. Implement command proposals, approval/rejection, streamed output in the separate terminal area, and cancellation.
7. Add tests for configuration, streaming parsing, workspace boundaries, approvals, conflict detection, and command lifecycle.
8. Document setup and the configuration format.

**Implementation rule:** treat this document as the MVP contract. If a behavior is not specified here, prefer the smallest implementation that preserves the principles in section 2 rather than adding framework or product complexity.
