# Permabot E2E use-case tests

This is a test-only addition. It does not implement the Permabot VS Code extension.

## Covered use case

The deterministic Fibonacci scenario verifies the intended end-to-end workflow:

1. Open the Permabot chat tab.
2. Submit the prompt: "Write a Python program that prints the first 10 Fibonacci numbers, then run it."
3. Receive streamed thinking/status content and a proposed file change from a local mock OpenAI-compatible server.
4. Verify the proposed file is not written before approval.
5. Approve the diff and verify fibonacci.py is created with the expected content.
6. Receive a proposed shell command.
7. Verify the command has not run before approval.
8. Approve the command and verify its output appears in the separate Permabot terminal area.
9. Verify thinking and final answer content are represented separately, including their muted/normal presentation styles.

The mock server is deterministic. It does not call an external model and requires no credentials.

## Running

From this directory, run npm install followed by npm test.

Until the VS Code extension manifest exists at the repository root, the launcher reports a skip. Once the extension is implemented, it launches the actual extension in an isolated VS Code instance and runs the suite.

## Extension testability contract

The future extension must expose the following commands only in extension-development/test mode (or through an equivalent test adapter):

| Command | Contract |
|---|---|
| permabot.openChat | Opens the Permabot chat view |
| permabot.testing.submitPrompt | Accepts a prompt string and submits it through the real agent runtime |
| permabot.testing.getSnapshot | Returns a serializable state snapshot |
| permabot.testing.acceptChange | Accepts a pending file-change proposal ID |
| permabot.testing.runCommand | Approves and runs a pending command proposal ID |

The test adapter must delegate to the same runtime, approval manager, file operations, and command runner used by the UI. It must not bypass approval gates or fake successful file/command execution.

### Snapshot shape

The permabot.testing.getSnapshot command returns an object matching this shape:

    interface PermabotTestSnapshot {
      messages: Array<{
        kind: "thinking" | "final" | "user" | "status";
        presentation: "muted" | "normal";
        text: string;
      }>;
      pendingChanges: Array<{
        id: string;
        path: string;
        operation: "create" | "update" | "delete";
        diff: string;
        status: "pending" | "accepted" | "rejected" | "applied" | "failed";
      }>;
      pendingCommands: Array<{
        id: string;
        command: string;
        status: "pending" | "running" | "rejected" | "completed" | "failed" | "cancelled";
      }>;
      terminal: {
        visible: boolean;
        viewId: "permabot.terminal";
        runs: Array<{
          command: string;
          output: string;
          exitCode: number | null;
          status: "running" | "completed" | "failed" | "cancelled";
        }>;
      };
    }

The snapshot is read-only. Actions must go through the approval commands above.

## CI behavior before implementation

GitHub Actions installs the isolated test dependencies and invokes the launcher. If the root extension manifest is not present yet, the E2E job reports a successful skip rather than pretending that the extension was tested. As soon as a VS Code extension manifest with engines.vscode is added at the repository root, the same job launches VS Code and runs the actual use case.

## Notes

- Python 3 must be available in the VS Code CI environment because the test approves and runs python fibonacci.py.
- The GitHub Actions workflow installs Python explicitly.
- The mock server emits OpenAI-compatible Server-Sent Events, including a separate reasoning_content delta and native tool-call deltas.
