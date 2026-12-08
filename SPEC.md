# Permabot — Product & Technical Specification

**Status:** Active product contract  
**Repository:** `bbodin-assistant/permabot`  
**Target:** Visual Studio Code extension  
**Scope:** Local-first, session-based coding agent for VS Code

## 1. Product goal and operating principles

Permabot is a VS Code coding assistant backed by a user-configured OpenAI-compatible LLM server.

1. Local-first: connect directly to the configured endpoint.
2. Human approval: no file write or shell command execution without explicit approval.
3. Verifiable behavior: distinguish proposals, approvals, starts, results, and failures. Never claim an action occurred without local execution evidence.
4. Auditable behavior: visibly record every agent operation, including read-only workspace inspection.
5. Persistent sessions: switching views, tabs, or restarting VS Code must not silently erase conversation history.
6. Workspace-scoped: workspace tools and commands remain inside the active workspace unless a future explicitly approved capability says otherwise.

## 2. Chat view and interaction

- Provide a Permabot Activity Bar/sidebar chat view and a standalone chat fallback.
- Keep the prompt composer visible at the bottom while the transcript scrolls independently.
- Provide a live, continuously updated status line (for example: Ready, Running self-check, Sending request, Waiting for model server, Receiving response, Reading file, Listing directory, Waiting for approval, Running command, Completed, Failed, Cancelled).
- Render exactly one timestamp per transcript entry. The renderer owns the timestamp; message text must not duplicate it.
- The More Actions control is rendered as `...`; its menu opens anchored directly below the control, not centered on screen.
- Switching tabs or hiding/revealing the view must preserve the active session and its transcript.
- Enter sends; Shift+Enter inserts a newline. Prevent duplicate active submissions and support cancellation.

## 3. Sessions and conversation history

### 3.1 Session model

- A session has a stable unique ID, title, created-at timestamp, updated-at timestamp, and ordered messages/events.
- Provide a session selector/list and actions to create a new session, reopen an existing session, and rename a session.
- Switching sessions restores that session's transcript, pending approvals, and conversation context without mixing data between sessions.
- A session is retained when the user switches tabs, closes/reopens the view, reloads the VS Code window, or restarts VS Code.
- Persist sessions in VS Code extension storage (workspace-scoped or global storage with workspace identity recorded). Do not rely on webview memory.
- Use an explicit storage schema version and safe migration strategy. Handle corrupt/unreadable session data without silently discarding it.
- Session history must not be sent to a different session's model context.
- Provide a clear way to delete a session and confirm destructive deletion.

### 3.2 Message records and timestamps

Every user, assistant, thinking, status, tool, approval, and tool-result event must have:
- Unique event/message ID.
- Session ID.
- Role/kind and presentation.
- Exact text or structured event payload.
- Creation timestamp in ISO 8601 UTC, rendered in the user's local date/time.
- For streamed messages, preserve a stable message ID and update its content; record completion time when streaming ends.

Display timestamps for sent and received messages. Tool activity entries must also show when the operation was requested, started, and completed/failed/cancelled where applicable.

## 4. Model discovery, metadata, and reasoning capability

- Before using a configured model, query `GET /v1/models` and verify the selected model ID.
- Populate the Settings model selector from the server's live `/v1/models` response.
- On model selection, call `POST /api/show` where available, then fall back to `GET /v1/models/{id}`.
- Display concise selected-model facts and the endpoint used in Settings: reasoning support, context-window/token limit when provided, and metadata source. Keep verbose raw model-show payloads out of the chat transcript.
- Determine reasoning support only from explicit metadata: `reasoning`/`thinking` capabilities, a supported `reasoning_effort` parameter, or an explicit boolean capability flag. Never infer support from model names.
- Enable reasoning-effort selection only when support is explicitly advertised; otherwise disable it and explain why.
- Inspect the selected model before the first chat request after startup or a model change. Send `reasoning_effort` only when model support is confirmed and the server has not rejected the parameter.
- Audit model-list and model-detail requests/responses without logging credentials. Keep this detailed diagnostic data in structured audit records rather than emitting full payloads as chat messages.

## 5. Streaming, request transparency, and validation

- Stream provider response deltas into the chat as they arrive; update the visible message incrementally rather than waiting for the completed response.
- Render provider-supplied reasoning deltas live in a separate muted Model notes block. Keep it expanded while reasoning is arriving, then collapse it automatically when the first final-answer content delta arrives. The user can reopen it.
- Do not fabricate, infer, or expose hidden model reasoning. Show only reasoning fields actually returned by the configured server.
- Before each model request, retain the exact serialized JSON request body, including system prompt, full conversation, tool definitions, model and generation parameters. Display it as a timestamped, clickable expandable LLM request block in the transcript. Include endpoint and request headers but redact authorization credentials.
- Preserve request blocks in session history so users can inspect what was sent after switching sessions or restarting VS Code.
- Validate all tool payloads before dispatch: complete protocol envelope, valid JSON, known tool name, object arguments, required fields and field types. No partial or malformed payload may execute.
- If the text tool protocol is malformed, suppress the raw marker, record the validation failure, and perform at most one bounded format-correction retry with explicit feedback. If the retry is invalid, stop and state that no action was taken.
- For schema-invalid native or text tool arguments, return a structured validation error to the model for correction; never execute the invalid call.
- Record validation failures, retry attempts, and outcomes in the visible audit trail.
- Present the startup self-check as one concise chat message, not one chat message per internal probe. Keep per-probe subprocess and HTTP evidence in the structured audit record. Summarize OS/workspace/Node, available local tools, configured model, reasoning support, context-window size when known, and chat/SSE/tool compatibility.
- Never dump the complete `/api/show` response into the chat transcript. The chat summary must surface important model capabilities, especially reasoning support and context-window/token size when available.

## 6. Thinking and reasoning effort

- Render provider-supplied reasoning content separately from final answers in a muted, expandable section.
- Do not fabricate, infer, or expose hidden model reasoning. Show only reasoning fields actually returned by the configured server.
- When the server returns no reasoning field, show a clear activity/status indicator while work is in progress; explain that the provider did not return separate reasoning content.
- Add a user-configurable reasoning effort setting with supported values `low`, `medium`, and `high`.
- Default reasoning effort is **high**, but it is selectable and sent only for models advertising support.
- Send the configured value using the OpenAI-compatible `reasoning_effort` request field. If the server rejects or ignores this field, show a clear compatibility message and do not claim the requested effort was applied.
- Expose the setting in Permabot Settings and persist it in `.permabot/config.json`.

## 7. Activity and audit trail

### 5.1 Complete visible activity log

The chat must provide a chronological, inspectable activity timeline. Log all operations initiated by Permabot, including:
- Workspace self-checks and environment probes (identify each command/process and purpose).
- Directory listings, including the requested relative path and returned paths/count.
- File reads, including relative path, byte count, and success/failure. Do not expose full file contents in the activity summary by default.
- File searches, including query, searched scope, match count, and result status.
- File-change proposals, diffs, approvals, rejections, application, and errors.
- Shell command proposals, approval/rejection, process start, working directory, exact command, stdout, stderr, exit code, and final status.
- HTTP/model requests: endpoint (without credentials), model, request start/end, response status, elapsed time, retries/fallback mode, cancellation, and errors. Never log API keys.
- Tool-call name, validated arguments (redact secrets), start/end time, and exact result summary.

### 5.2 Evidence-based status and claims

- A command is **proposed** until the user explicitly approves it.
- It is **approved** only after the user presses Run.
- It is **running** only after the child process has actually spawned.
- It is **completed** only after the process closes with exit code 0.
- It is **failed** for spawn errors, signals, or non-zero exit codes; report the actual exit code where available.
- It is **cancelled** only when termination is confirmed.
- Never infer success from a model statement, an approval click, an empty output, or a tool-call request.
- If no execution record exists, explicitly say the command was not run / cannot be verified.
- Keep an append-only event history for actions. Do not let model-generated text overwrite or fabricate local audit events.
- Show a clear distinction between model claims and extension-verified facts.

### 5.3 No hidden command execution

- No shell command may run automatically from model output, tool parsing, rendering, self-check display, or session restoration.
- All user-requested shell commands must become visible approval proposals, including trivial commands such as `echo toto`.
- The exact command and working directory must be displayed before approval.
- Execute only the exact approved command.
- Read-only self-check subprocesses must be explicitly listed in the activity log, with their command, arguments, working directory, and result.
- Tests must verify that a conversational prompt such as “Who are you?” does not trigger workspace tools or shell commands.

## 8. Model protocol and agent behavior

- Support native OpenAI-compatible tool/function calling.
- If the server rejects API tools, retry using the documented text-command protocol.
- Parse only complete, well-formed Permabot tool markers; malformed or incidental marker-like text must remain ordinary assistant text.
- The system prompt must instruct the model to answer ordinary conversational questions directly, without inspecting files or invoking tools unless the user's request requires workspace information or an action.
- Validate tool names and arguments locally.
- Read-only tools may execute directly when relevant, but every read operation must appear in the audit timeline.
- Write and command tools create pending approval records; they never execute directly.
- Bound tool-call rounds and support cancellation.
- A model's assertion that it performed an action is not evidence that the action occurred.

## 9. Workspace tools and boundaries

Initial tools:
| Tool | Access | Behavior |
|---|---|---|
| `list_files` | Read | List workspace files under a relative directory, respecting ignore rules |
| `read_file` | Read | Read a UTF-8 text file inside the workspace |
| `search_files` | Read | Search filenames and text in the workspace |
| `propose_file_change` | Approval | Propose create/update/delete; never write directly |
| `propose_command` | Approval | Propose exact shell command; never execute directly |

- Resolve paths against the active workspace root.
- Reject absolute paths and paths resolving outside the workspace.
- Resolve symbolic links before access checks.
- Respect `.gitignore` and exclude common dependency/build directories by default.
- Reject binary files and enforce documented file-size limits.
- Do not access files outside the workspace.

## 10. File-change lifecycle

Each proposal has a unique ID, session ID, relative path, operation, original content/hash, proposed content, unified diff, timestamps, and status.

1. Validate path and operation.
2. Read current file and calculate hash.
3. Display the diff and log the read/proposal.
4. Wait for explicit approval.
5. Re-check the file hash.
6. Apply only if unchanged; fail safely on conflicts.
7. Record applied/failed outcome and timestamp.
8. Rejection must not alter the workspace.

## 11. Command lifecycle

Each command record has a unique ID, session ID, exact command, working directory, explanation, proposal/approval/start/end timestamps, stdout, stderr, exit code, and status.

1. Validate working directory inside workspace.
2. Display exact command and working directory.
3. Wait for explicit Run approval.
4. Spawn only after approval and log the actual process start.
5. Stream stdout and stderr into the separate Permabot Terminal view and activity timeline.
6. Record spawn errors, termination signal, exit code, and final status.
7. Support cancellation and record its outcome.
8. Never report success unless the process completed with exit code 0.

## 12. Configuration

Workspace configuration: `.permabot/config.json`.

Example:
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

| Field | Required | Description |
|---|---:|---|
| `provider` | Yes | Initially `openai-compatible` |
| `baseUrl` | Yes | API base URL |
| `apiKeyEnv` | No | Environment variable holding API key |
| `model` | Yes | Server model ID |
| `temperature` | No | Sampling temperature |
| `maxTokens` | No | Maximum response tokens |
| `requestTimeoutMs` | No | Request timeout |
| `reasoningEffort` | No | `low`, `medium`, or `high`; default `high` |

Never store or log API key values. Validate settings and report unsupported server parameters explicitly.

## 13. UI requirements

- Chat transcript with timestamped user, assistant, thinking, status, and activity entries.
- Persistent composer pinned to the bottom.
- Live provider-supplied thinking/model notes, expanded while arriving and collapsed when final output begins.
- Timestamped expandable LLM request blocks containing the exact serialized request body, with credentials redacted.
- Visible tool-format validation, bounded repair retries, and validation audit records.
- Live status text.
- Session selector and create/rename/delete session controls.
- Auditable activity timeline with filters/details where practical.
- Pending file changes and command approvals with explicit actions.
- Separate terminal view with streaming stdout/stderr and stop action.
- Settings loads the live `/v1/models` list, displays concise selected-model facts from `/api/show` or `/v1/models/{id}`, and enables reasoning effort only when explicitly supported.
- Place a Refresh control immediately beside the Base URL input. Refresh must use the current unsaved Base URL and form values, request that server’s `/v1/models`, and update the selector. Ignore stale model-list and model-detail responses from earlier refresh/selection requests. Show which Base URL supplied the current list and report failures clearly.
- Initialize the Base URL field and JSON preview from the effective workspace configuration (`.permabot/config.json`, falling back to VS Code `permabot.*` settings). Changes typed into the field must be reflected in the preview and used by Refresh without requiring Save first.

## 14. Architecture

- Extension host: VS Code integration, session persistence, workspace access, config, command process lifecycle, audit events.
- Chat webview: transcript, timestamps, session controls, activity details, approvals, composer, status.
- LLM client: OpenAI-compatible SSE, tool protocol fallback, reasoning effort, cancellation, request diagnostics.
- Agent runtime: session-bound conversation, tool validation, bounded loop.
- Workspace tools: safe list/read/search with audit instrumentation.
- Approval manager: file/command approvals and conflict checks.
- Command runner: exact approved command, streaming output, exit status, cancellation.
- Storage: versioned persistent sessions and append-only action records.

## 15. Non-functional requirements

- TypeScript with strict type checking.
- No mandatory external backend, telemetry, or third-party prompt upload.
- Never log credentials.
- Keep UI responsive and stream model/command output.
- Handle network failures, malformed tool calls, timeouts, cancellations, extension deactivation, and corrupt session storage.
- Audit data must distinguish locally verified events from model-generated statements.
- Tests cover session persistence/isolation, timestamps, audit completeness, no hidden execution, command status truthfulness, tool-less protocol, reasoning effort, and view switching.

## 16. Acceptance criteria

1. A prompt such as “Who are you?” receives a direct conversational answer and does not list/read/search files or run commands.
2. Switching tabs and reopening the view preserves the current session.
3. Multiple sessions can be created and restored independently.
4. Every sent and received message displays its timestamp.
5. Session history survives VS Code reload/restart.
6. Every workspace read/list/search and every subprocess is visible in the activity timeline.
7. No command runs without explicit approval.
8. A command is never reported successful unless the extension records exit code 0.
9. `echo toto` is proposed, approved, executed, and reported with verifiable output/exit status; if not approved, it is not run.
10. The activity log shows exact command, cwd, process state, stdout, stderr, exit code, and timestamps.
11. Thinking content is expandable when the provider supplies it; otherwise a truthful activity indicator is shown.
12. Model selection comes from `/v1/models`; selected-model details are displayed, and reasoning effort is available and sent only when the model explicitly advertises support.
13. Assistant output streams incrementally; provider reasoning is visible live and auto-collapses when final output begins.
14. Every LLM request is inspectable through a timestamped expandable transcript block containing the exact request JSON body with credentials redacted.
15. Malformed tool payloads are validated and rejected before dispatch, followed by at most one corrective retry; invalid tool arguments are schema-checked before any workspace action.
16. The specification remains the source of truth for all transparency and safety behaviours.
17. The startup self-check appears as exactly one concise chat entry; detailed individual probes remain in the structured audit only.
18. System/audit messages show one timestamp, not a timestamp embedded in the text plus a renderer timestamp.
19. Verbose model-show JSON is not emitted into chat; reasoning capability and context token size are summarized when available.
20. The Base URL field is initialized from effective configuration, has an adjacent Refresh control, and refreshes the model list from the current unsaved value while ignoring stale responses.
13. All previous Permabot requirements remain: safe workspace boundaries, diff previews, stale-file protection, explicit approvals, terminal streaming, cancellation, self-check, update checker, and tool-less server fallback.
14. This specification is the contract: implementation and tests must be updated whenever requirements change.

## 17. Previously requested product requirements retained

- Startup self-check: report OS/platform, workspace, Node, available local tools, server/model availability, SSE support, and API-tool support. Log each local probe.
- Auto-open chat at startup (user configurable).
- Settings UI with live JSON preview and atomic save.
- GitHub stable-release update checks, manual check, verified VSIX download, and user-confirmed installation.
- Text-based tool-call fallback for servers that do not support native API tools.
- More Actions anchored under the `...` control.
- Live operational status and expandable model notes.
- Prompt composer remains visible.
- File changes and shell commands always require explicit approval.
