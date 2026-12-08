const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vscode = require("vscode");
const { startMockOpenAIServer, FIBONACCI_SOURCE } = require("./mock-openai-server");

suite("Permabot E2E: write and run Fibonacci", function () {
  this.timeout(120000);

  let mock;
  let workspaceRoot;

  suiteSetup(async function () {
    assert.equal(process.env.PERMABOT_E2E, "1", "Tests must run in the VS Code E2E host.");
    assert.ok(vscode.workspace.workspaceFolders?.length, "A temporary workspace must be open.");

    workspaceRoot = vscode.workspace.workspaceFolders[0].uri.fsPath;
    fs.mkdirSync(path.join(workspaceRoot, ".permabot"), { recursive: true });
    mock = await startMockOpenAIServer();

    fs.writeFileSync(
      path.join(workspaceRoot, ".permabot", "config.json"),
      JSON.stringify({
        provider: "openai-compatible",
        baseUrl: mock.baseUrl,
        model: "mock-coder",
        temperature: 0,
        maxTokens: 2048,
        requestTimeoutMs: 30000
      }, null, 2)
    );
  });

  suiteTeardown(async function () {
    if (mock) await mock.close();
  });

  test("proposes a Fibonacci file, waits for approval, proposes a command, and shows its output", async function () {
    const filePath = path.join(workspaceRoot, "fibonacci.py");
    assert.equal(fs.existsSync(filePath), false);

    // Test-only command contract; these commands must delegate to the real
    // extension runtime and must not bypass user approval.
    await vscode.commands.executeCommand("permabot.openChat");
    await vscode.commands.executeCommand(
      "permabot.testing.submitPrompt",
      "Write a Python program that prints the first 10 Fibonacci numbers, then run it."
    );

    let snapshot = await waitForSnapshot((state) => state.pendingChanges?.length === 1);

    assert.equal(fs.existsSync(filePath), false, "The file must not be written before approval.");
    assert.equal(snapshot.pendingChanges[0].path, "fibonacci.py");
    assert.equal(snapshot.pendingChanges[0].operation, "create");
    assert.match(snapshot.pendingChanges[0].diff, /\\+.*numbers/);
    assert.equal(snapshot.pendingChanges[0].status, "pending");

    await vscode.commands.executeCommand(
      "permabot.testing.acceptChange",
      snapshot.pendingChanges[0].id
    );

    await waitForCondition(() => fs.existsSync(filePath), "Approved Fibonacci file was not created.");
    assert.equal(fs.readFileSync(filePath, "utf8"), FIBONACCI_SOURCE);

    snapshot = await waitForSnapshot((state) => state.pendingCommands?.length === 1);
    assert.equal(snapshot.pendingCommands[0].command, "python fibonacci.py");
    assert.equal(snapshot.pendingCommands[0].status, "pending");
    assert.equal(snapshot.terminal?.runs?.length || 0, 0, "Command must not run before approval.");

    await vscode.commands.executeCommand(
      "permabot.testing.runCommand",
      snapshot.pendingCommands[0].id
    );

    snapshot = await waitForSnapshot((state) =>
      state.terminal?.runs?.some((run) =>
        run.command === "python fibonacci.py" &&
        run.status === "completed" &&
        run.exitCode === 0
      )
    );

    const run = snapshot.terminal.runs.find((item) => item.command === "python fibonacci.py");
    assert.match(run.output, /0 1 1 2 3 5 8 13 21 34/);
    assert.equal(snapshot.terminal.visible, true, "The separate Permabot Terminal area must be visible.");
    assert.equal(snapshot.terminal.viewId, "permabot.terminal", "Command output must be hosted separately from chat.");
    assert.equal(mock.requestCount, 3, "Expected file proposal, command proposal, and final-answer turns.");

    assert.ok(
      snapshot.messages?.some((message) =>
        message.kind === "thinking" && message.presentation === "muted" && /Fibonacci/.test(message.text)
      ),
      "Thinking/status content must be rendered separately in a muted style."
    );
    assert.ok(
      snapshot.messages?.some((message) =>
        message.kind === "final" && message.presentation === "normal" &&
        /printed the first 10 Fibonacci numbers/.test(message.text)
      ),
      "Final answer must use normal presentation, separately from thinking."
    );

    assert.equal(mock.requests[0].model, "mock-coder");
    assert.equal(mock.requests[0].stream, true);
    assert.match(
      mock.requests[0].messages.map((message) => message.content || "").join("\\n"),
      /first 10 Fibonacci numbers/
    );
  });
});

async function waitForSnapshot(predicate, timeoutMs = 30000) {
  let lastSnapshot;
  await waitForCondition(async () => {
    lastSnapshot = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    return predicate(lastSnapshot || {});
  }, "Timed out waiting for expected Permabot state.", timeoutMs);
  return lastSnapshot;
}

async function waitForCondition(condition, message, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;

  while (Date.now() < deadline) {
    try {
      if (await condition()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  if (lastError) throw lastError;
  throw new Error(message);
}
