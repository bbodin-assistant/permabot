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
    assert.match(snapshot.pendingChanges[0].diff, /\+.*numbers/);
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
      mock.requests[0].messages.map((message) => message.content || "").join("\n"),
      /first 10 Fibonacci numbers/
    );
  });

  test("persists sessions, timestamps messages, blocks irrelevant tools, and verifies command execution", async function () {
    const original = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    const originalSessionId = original.activeSessionId;
    await vscode.commands.executeCommand("permabot.testing.newSession");
    let snapshot = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    const sessionId = snapshot.activeSessionId;
    assert.notEqual(sessionId, originalSessionId);
    assert.equal(snapshot.sessions.length, 2);

    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Who are you?");
    snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /I am Permabot/.test(message.text)));
    assert.ok(snapshot.messages.filter(message => message.kind === "user" || message.kind === "final").every(message => message.timestamp), "Sent and received messages must have timestamps.");
    assert.ok(snapshot.audit.some(event => event.action === "Irrelevant tool calls blocked"), "The irrelevant list_files call must be blocked and audited.");
    assert.equal(snapshot.audit.some(event => event.category === "Workspace" && event.action === "Directory listing"), false, "Identity questions must not inspect the workspace.");
    console.log("PERMABOT_DIAGNOSTIC", JSON.stringify({requestCount:mock.requestCount,requestLength:mock.requests.length,activeSessionId:snapshot.activeSessionId,messages:snapshot.messages.map(message=>({kind:message.kind,text:message.text.slice(0,100)})),audit:snapshot.audit.map(event=>({category:event.category,action:event.action,details:event.details.slice(0,100)}))}));
    assert.ok(mock.requests.length >= 4, "Expected a model request for the identity question.");
    assert.equal(mock.requests[3].reasoning_effort, "high");

    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Who are you?");
    snapshot = await waitForSnapshot(state => state.messages?.filter(message => message.kind === "final" && /I am Permabot/.test(message.text)).length >= 2);
    assert.ok(snapshot.audit.some(event => event.action === "Tool-like assistant text suppressed"), "Malformed permabot_tool text must not be shown or treated as a tool call.");
    assert.equal(snapshot.audit.some(event => event.category === "Workspace" && event.action === "Directory listing"), false);

    await vscode.commands.executeCommand("permabot.testing.submitPrompt", 'Please execute "echo toto"');
    snapshot = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    console.log("PERMABOT_ECHO_DIAGNOSTIC", JSON.stringify({requestCount:mock.requestCount,requests:mock.requests.length,status:snapshot.statusText,pending:snapshot.pendingCommands,messages:snapshot.messages.slice(-8).map(message=>({kind:message.kind,text:message.text.slice(0,160)})),audit:snapshot.audit.slice(-8).map(event=>({action:event.action,details:event.details}))}));
    snapshot = await waitForSnapshot(state => state.pendingCommands?.some(command => command.command === "echo toto" && command.status === "pending"));
    assert.equal(snapshot.terminal.runs.length, 0, "A model claim must not execute a command.");
    assert.ok(snapshot.audit.some(event => event.action === "Command proposed" && /echo toto/.test(event.details)));

    const pending = snapshot.pendingCommands.find(command => command.command === "echo toto");
    await vscode.commands.executeCommand("permabot.testing.runCommand", pending.id);
    snapshot = await waitForSnapshot(state => state.terminal.runs?.some(run => run.command === "echo toto" && run.status === "completed"));
    console.log("PERMABOT_AFTER_ECHO", JSON.stringify({requestCount:mock.requestCount,run:snapshot.terminal.runs.find(run=>run.command==="echo toto"),status:snapshot.statusText,messages:snapshot.messages.slice(-8).map(message=>({kind:message.kind,text:message.text.slice(0,200)})),audit:snapshot.audit.slice(-10).map(event=>({action:event.action,details:event.details.slice(0,200),status:event.status}))}));
    snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /approved command completed/.test(message.text)));
    assert.equal(snapshot.pendingCommands.some(command => command.status === "pending"), false, "A completed command must not be proposed again when the agent resumes.");
    const echoRun = snapshot.terminal.runs.find(run => run.command === "echo toto");
    assert.match(echoRun.stdout, /toto/);
    assert.equal(echoRun.cwd, fs.realpathSync(workspaceRoot));
    assert.ok(echoRun.startedAt && echoRun.completedAt);
    assert.ok(snapshot.audit.some(event => event.action === "Process spawned" && /echo toto/.test(event.details)));
    assert.ok(snapshot.audit.some(event => event.action === "Process finished" && /"exitCode":0/.test(event.details)));

    await vscode.commands.executeCommand("permabot.testing.reloadSessions");
    const afterReload = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    assert.equal(afterReload.activeSessionId, sessionId);
    assert.ok(afterReload.messages.some(message => /Who are you/.test(message.text)), "The active transcript must be restored from persisted workspace state.");

    await vscode.commands.executeCommand("permabot.testing.switchSession", originalSessionId);
    const restored = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    assert.equal(restored.activeSessionId, originalSessionId);
    assert.ok(restored.messages.some(message => /first 10 Fibonacci numbers/.test(message.text)));
    await vscode.commands.executeCommand("permabot.testing.switchSession", sessionId);
    const resumed = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    assert.equal(resumed.activeSessionId, sessionId);
    assert.ok(resumed.messages.some(message => /Who are you/.test(message.text)));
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
