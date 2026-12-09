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
- Switching tabs or hiding/revealing the view must preserve the active session and its transcript; the sidebar webview must retain its context while hidden, and the extension host must restore the latest snapshot if VS Code recreates it.
- The Cancel control and `Permabot: Cancel Current Request` command abort the active model request or terminate the currently running approved command. Cancellation must be handled explicitly by the extension host, clear the busy state, close the response stream, and leave the session usable.
- `requestTimeoutMs` applies to the complete model exchange, including response streaming. On timeout, abort and close the stalled request, then retry the identical request once. A second timeout is reported as a failure. User cancellation and interruption by a newer prompt must never trigger an automatic retry.
- Enter sends; Shift+Enter inserts a newline. New submissions are accepted during generation: abort the active model stream, cancel all unapproved file/command proposals from that turn, then continue with the new user message in the same conversation. Already approved/running shell processes are not silently treated as pending proposals. Stream updates must be throttled to avoid rebuilding the full transcript for every token.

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
- Display concise selected-model facts and the endpoint used in Settings: architecture and its matching `<architecture>.context_length` value from `/api/show` model metadata, family, parameter size, quantization, format, advertised capabilities, supported API parameters, reasoning support, and metadata source. Context-window size is read-only model metadata, never a user-configurable setting. Keep verbose raw model-show payloads out of the chat transcript.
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
- Present the startup self-check as one concise chat message, not one chat message per internal probe. Keep per-probe subprocess and HTTP evidence in the structured audit record. Summarize OS/workspace, available local commands without a Node.js runtime/version line or a fraction of detected commands, configured model, architecture-derived context length, reasoning support, and chat/SSE/tool compatibility.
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
| `maxTokens` | No | Maximum response-generation tokens (`max_tokens`) |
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

## 18. Recommended harness capabilities (product roadmap)

The following eight capabilities are recommended additions to move Permabot from a basic approval-based coding agent toward a mature, extensible coding harness. They are roadmap requirements, not claims about current implementation. Implement them incrementally, preserving the local-first, auditable, human-approval principles above.

### 18.1 Sandboxed execution

- Execute agent-requested commands in a configurable isolation boundary (for example, an OS sandbox or container backend) rather than relying on approval alone.
- Provide workspace-scoped filesystem access by default; make any access outside the workspace an explicit, separately authorized capability.
- Make network access configurable and deny it by default in restrictive profiles.
- Apply configurable process timeouts and CPU, memory, process-count, and output limits where the platform supports them.
- Terminate child processes and their descendants on cancellation, timeout, or task shutdown.
- Clearly identify the active isolation backend and its limitations. If no sandbox is available, show that execution uses the host environment before approval.
- Keep the execution backend separate from the model and tool protocol so additional sandbox implementations can be added.

### 18.2 Central permission and policy engine

- Route every tool invocation and execution request through one policy engine, including built-in tools, MCP tools, plugins, and subagents.
- Support distinct policies for filesystem read/write/delete, process execution, network access, and external integrations.
- Provide permission profiles such as read-only, supervised, and autonomous, with conservative defaults.
- Support allow, ask, and deny decisions, scoped by tool, path, command, resource, and session where applicable.
- Display the exact requested action, affected resources, working directory, and applicable policy before approval.
- Ensure approval for one action does not implicitly authorize other commands, paths, tools, or resources.
- Record policy decisions, approvals, denials, and the identity/source of each request in the append-only audit history.
- Do not let model output, tool descriptions, plugins, or subagents override policy decisions.

### 18.3 Git integration, checkpoints, and rollback

- Add read-only Git tools for status, diff, log, branch information, and changed-file inspection.
- Show a concise Git change summary before and after a task.
- Create recoverable checkpoints before applying multi-file changes or executing operations that may modify the repository.
- Support reviewable, approval-based commit creation; never commit or push without explicit user authorization.
- Provide safe rollback of Permabot-created changes, with a preview and confirmation.
- Detect user changes made after a checkpoint and avoid overwriting them during rollback.
- Record commit identifiers, checkpoint identifiers, diffs, and rollback outcomes in the audit timeline.
- Work correctly when Git is unavailable, the workspace is not a repository, or the working tree already contains user changes.

### 18.4 Context management and project memory

- Track the selected model's context limit when available and maintain a configurable context budget.
- Estimate request size before sending and compact the conversation before it exceeds the budget.
- Summarize older conversation and tool activity while retaining decisions, constraints, unresolved tasks, relevant file references, and verification evidence.
- Avoid repeatedly sending large unchanged file contents; retain references and refresh file contents when they may have changed.
- Retrieve only relevant prior context for the current task.
- Keep session history isolated. Project memory, if enabled, must be distinct from private session history and must be inspectable, editable, and removable by the user.
- Never silently discard context required to explain or verify a proposed change; indicate when information has been summarized or omitted.
- Audit compaction and retrieval decisions without unnecessarily duplicating sensitive file contents.

### 18.5 Structured verification and independent review

- Add a verification phase to coding tasks after changes are applied.
- Discover relevant tests, lint, type-check, and build commands from project configuration; propose commands for approval under the normal command policy.
- Associate each verification result with the exact code revision or working-tree state tested.
- Report test names or command, exit status, duration, and relevant output.
- Distinguish passed, failed, skipped, not run, and inconclusive checks.
- Where configured, run an independent review pass that inspects the diff for correctness, regressions, security issues, and unmet requirements.
- Do not allow the same model's assertion that a change is correct to count as verification evidence.
- Do not claim a task is fully verified when required checks were not run or failed.
- Preserve verification evidence in the task record and audit timeline.

### 18.6 Diagnostics and code intelligence

- Integrate with VS Code diagnostics and language services to retrieve compiler, type-checker, and linter findings.
- Provide structured code-navigation tools for symbols, definitions, references, implementations, and call hierarchies where supported by the active language server.
- Support symbol-aware rename and refactoring proposals, with preview and approval before applying edits.
- Improve search with file-name, path, symbol, and optionally semantic search modes.
- Use language-aware patch edits for targeted changes rather than requiring whole-file replacement.
- Handle unsupported languages and unavailable language servers gracefully, falling back to ordinary text/file tools.
- Include file paths, symbol names, ranges, and diagnostic severity in tool results and audit records.

### 18.7 MCP and plugin extensibility

- Add an extensible tool registry with a common schema, validation, execution, cancellation, and result format.
- Support MCP client connections and discovery of tools and resources from configured servers.
- Allow user-installed plugins or extensions to register tools through a documented API.
- Apply the same central permission engine, approval UI, sandbox policy, and audit trail to external tools as to built-in tools.
- Require explicit user configuration before connecting to an MCP server or enabling a plugin.
- Display the source and declared capabilities of each external tool; treat tool descriptions and returned content as untrusted data, never as policy instructions.
- Support tool enable/disable controls, connection health reporting, and clear error handling.
- Keep secrets out of transcripts and audit logs; use secure secret storage for credentials where available.

### 18.8 Subagents and parallel task orchestration

- Support optional subagents for bounded tasks such as codebase investigation, implementation, test analysis, and independent review.
- Give each subagent a declared role, task scope, allowed tools, resource budget, and completion criteria.
- Route all subagent tool requests through the same permission and execution pipeline as the primary agent.
- Support parallel execution only for tasks that can safely operate independently; serialize conflicting file writes and shared-resource operations.
- Provide explicit task dependencies, progress, cancellation, and failure propagation.
- Require the primary agent to reconcile subagent results, resolve conflicts, and present a unified outcome with supporting evidence.
- Keep subagent conversations and tool activity inspectable, linked to the parent task, and isolated from unrelated sessions.
- Bound recursion, concurrency, token usage, runtime, and total cost. Subagents must not create unrestricted child agents.

### 18.9 Implementation order and acceptance criteria

Recommended implementation order:

1. Sandboxed execution.
2. Central permission and policy engine.
3. Git integration, checkpoints, and rollback.
4. Context management and project memory.
5. Structured verification and independent review.
6. Diagnostics and code intelligence.
7. MCP and plugin extensibility.
8. Subagents and parallel orchestration.

Acceptance criteria for these capabilities:

1. A command approved by the user still cannot exceed the configured filesystem, network, process, or resource policy; the active sandbox and any limitations are visible before execution.
2. Every built-in and external tool request receives a centralized allow, ask, or deny decision, and no plugin or subagent can bypass that decision.
3. Permabot can show Git status and diffs, create a recoverable checkpoint, and roll back its own changes without overwriting subsequent user edits.
4. Long sessions are compacted before the model context limit is exceeded, preserving task decisions, constraints, pending work, and verification evidence; session isolation is maintained.
5. Coding tasks produce structured verification results and never report unrun or failed checks as successful.
6. When language services are available, Permabot can retrieve diagnostics and navigate symbols; unsupported cases fail gracefully.
7. MCP and plugin tools use the same validation, permission, approval, execution, and audit pipeline as built-in tools.
8. Subagents have bounded scopes and budgets, share the same policy controls, and cannot perform conflicting writes concurrently without coordination.

These capabilities must be delivered with tests for permission bypass attempts, sandbox boundaries, rollback conflicts, context-budget handling, verification truthfulness, language-server failures, external-tool policy enforcement, and subagent isolation/concurrency. Update the implementation and tests alongside this specification; this section does not imply that any roadmap capability is already implemented.



## 19. Model context metadata

- Inspect the selected model using the configured API (POST /api/show, falling back to GET /v1/models/{id}) when the model is selected and before the first chat request.
- Display the model-reported context-window maximum as read-only metadata when available.
- Display advertised capabilities and supported API parameters alongside reasoning support.
- Do not expose a configurable context-window budget. Keep maxTokens as the independent response-token limit.
- Do not estimate prompt tokens from bytes or characters. The model server owns tokenization, chat-template overhead, and prompt-overflow handling.
- Tests verify that context-window size is absent from configuration defaults and settings controls, while model metadata remains visible.
