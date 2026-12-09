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
    const selfCheckMessages = snapshot.messages.filter(message => message.kind === "status" && message.text.startsWith("Permabot self-check"));
    assert.equal(selfCheckMessages.length, 1, "The startup self-check should be a single concise chat message.");
    assert.match(selfCheckMessages[0].text, /reasoning: supported/);
    assert.match(selfCheckMessages[0].text, /32,768 tokens/);
    assert.equal(snapshot.messages.some(message => message.text.startsWith("Model server:")), false, "Verbose model-show output must stay out of the chat transcript.");
    assert.equal(snapshot.messages.some(message => message.text.startsWith("[")), false, "Audit messages must not embed a second timestamp.");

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
    assert.equal(mock.requests[0].reasoning_effort, "high", "Reasoning effort must be sent only after model-show confirms support.");
    assert.equal(mock.requests[0].stream, true);
    const requestBlocks = snapshot.messages.filter(message => message.kind === "request");
    assert.equal(requestBlocks.length, 3, "Each model request must have a visible expandable request record.");
    const displayedRequest = JSON.parse(requestBlocks[0].text);
    const sentBody = JSON.parse(displayedRequest.body);
    assert.equal(displayedRequest.endpoint, mock.baseUrl + "/chat/completions");
    assert.equal(sentBody.model, mock.requests[0].model);
    assert.deepEqual(sentBody.messages, mock.requests[0].messages, "Inspectable request must match the exact messages sent to the server.");
    assert.equal(displayedRequest.headers.Authorization, "(not set)", "The request inspector must not invent or expose an authorization credential.");
    const thinkingMessages = snapshot.messages.filter(message => message.kind === "thinking");
    assert.ok(thinkingMessages.length >= 1);
    assert.equal(thinkingMessages[thinkingMessages.length - 1].expanded, false, "Thinking should auto-collapse once final output starts.");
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
    assert.ok(mock.requests.length >= 4, "Expected a model request for the identity question.");
    assert.equal(mock.requests[3].reasoning_effort, "high");
    const noReasoning = await vscode.commands.executeCommand("permabot.testing.inspectModel", "mock-no-reasoning");
    assert.equal(noReasoning.supportsReasoning, false, "A model without advertised thinking capability must not be classified as reasoning-capable.");

    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Who are you?");
    snapshot = await waitForSnapshot(state => state.messages?.filter(message => message.kind === "final" && /I am Permabot/.test(message.text)).length >= 2);
    assert.ok(snapshot.audit.some(event => event.action === "Tool-like assistant text suppressed"), "Malformed permabot_tool text must not be shown or treated as a tool call.");
    assert.equal(snapshot.audit.some(event => event.category === "Workspace" && event.action === "Directory listing"), false);

    await vscode.commands.executeCommand("permabot.testing.submitPrompt", 'Please execute "echo toto"');
    snapshot = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    snapshot = await waitForSnapshot(state => state.pendingCommands?.some(command => command.command === "echo toto" && command.status === "pending"));
    assert.equal(snapshot.terminal.runs.length, 0, "A model claim must not execute a command.");
    assert.ok(snapshot.audit.some(event => event.action === "Command proposed" && /echo toto/.test(event.details)));

    const pending = snapshot.pendingCommands.find(command => command.command === "echo toto");
    await vscode.commands.executeCommand("permabot.testing.runCommand", pending.id);
    snapshot = await waitForSnapshot(state => state.terminal.runs?.some(run => run.command === "echo toto" && run.status === "completed"));
    snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /approved command completed/.test(message.text)));
    assert.equal(snapshot.pendingCommands.some(command => command.status === "pending"), false, "A completed command must not be proposed again when the agent resumes.");
    assert.equal(mock.requestCount, 7, "The command result should cause one model continuation, not a duplicate command proposal.");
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
  test("repairs malformed text-tool output once and never executes an invalid payload", async function () {
    const filePath = path.join(workspaceRoot, "recovered.txt");
    assert.equal(fs.existsSync(filePath), false);
    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Create a file named recovered.txt containing recovered.");
    const snapshot = await waitForSnapshot(state => state.pendingChanges?.some(change => change.path === "recovered.txt" && change.status === "pending"));
    assert.equal(fs.existsSync(filePath), false, "No file may be written before explicit approval.");
    assert.ok(snapshot.audit.some(event => event.action === "Malformed tool protocol rejected" && event.status === "blocked"));
    assert.ok(snapshot.audit.some(event => event.action === "Format-repair retry requested" && event.status === "retry"));
    assert.ok(snapshot.messages.some(message => message.kind === "status" && /asking it once to correct the format/i.test(message.text)));
    assert.equal(snapshot.messages.some(message => message.kind === "final" && message.text.includes("<permabot_tool>propose_file_change")), false, "Malformed raw tool syntax must not appear as an assistant answer.");
    assert.ok(snapshot.messages.some(message => message.kind === "request" && message.text.includes("<permabot_tool>propose_file_change")), "The exact malformed response must remain visible in the correction request inspector.");
    assert.match(snapshot.messages.filter(message => message.kind === "request").at(-1).text, /FORMAT VALIDATION FAILED/);
    const proposal = snapshot.pendingChanges.find(change => change.path === "recovered.txt");
    await vscode.commands.executeCommand("permabot.testing.acceptChange", proposal.id);
    await waitForCondition(() => fs.existsSync(filePath), "Approved repaired file proposal was not applied.");
    assert.equal(fs.readFileSync(filePath, "utf8"), "recovered\n");
    const completed = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /Created recovered.txt/.test(message.text)));
    assert.equal(mock.requestCount, 10, "Malformed response should trigger exactly one repair request and one post-approval continuation.");
    assert.ok(completed.messages.some(message => message.kind === "request" && /FORMAT VALIDATION FAILED/.test(message.text)));
  });
  test("a new message interrupts the active model request and continues the same conversation", async function () {
    await vscode.commands.executeCommand("permabot.testing.newSession");
    const first = vscode.commands.executeCommand("permabot.testing.submitPrompt", "Start a slow turn that I will interrupt.");
    await waitForCondition(() => mock.requestCount >= 11, "The slow model request was not received.");
    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Replace that with the new request.");
    await first;
    const snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /processed the replacement request/.test(message.text)));
    assert.ok(snapshot.messages.some(message => message.kind === "user" && /slow turn/.test(message.text)));
    assert.ok(snapshot.messages.some(message => message.kind === "user" && /Replace that/.test(message.text)));
    assert.ok(mock.abortedRequests >= 1, "The previous streaming HTTP response must be aborted.");
    assert.equal(snapshot.pendingCommands.some(command => command.status === "pending"), false);
    assert.equal(snapshot.pendingChanges.some(change => change.status === "pending"), false);
  });
  test("a new message cancels unapproved command proposals", async function () {
    await vscode.commands.executeCommand("permabot.testing.newSession");
    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Run a command for me.");
    let snapshot = await waitForSnapshot(state => state.pendingCommands?.some(command => command.command === "echo should-not-run" && command.status === "pending"));
    const pending = snapshot.pendingCommands.find(command => command.command === "echo should-not-run");
    await vscode.commands.executeCommand("permabot.testing.submitPrompt", "Do not run it; tell me the result instead.");
    snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /did not run the cancelled command/.test(message.text)));
    assert.equal(snapshot.pendingCommands.find(command => command.id === pending.id).status, "cancelled");
    assert.equal(snapshot.terminal.runs.some(run => run.command === "echo should-not-run"), false);
  });

  test("retries a stalled model request once after the configured timeout", async function () {
    await vscode.commands.executeCommand("permabot.testing.newSession");
    const configPath = path.join(workspaceRoot, ".permabot", "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.requestTimeoutMs = 1000;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    await vscode.commands.executeCommand("permabot.openChat");
    const pending = vscode.commands.executeCommand("permabot.testing.submitPrompt", "Verify automatic retry after timeout.");
    const snapshot = await waitForSnapshot(state => state.messages?.some(message => message.kind === "final" && /succeeded after one timeout retry/.test(message.text)), 15000);
    await pending;
    assert.equal(mock.requestCount, 16, "The timed-out request should be followed by exactly one retry.");
    assert.ok(mock.abortedRequests >= 2, "The timed-out HTTP stream should be aborted before retrying.");
    assert.ok(snapshot.audit.some(event => event.action === "Request retry" && /configured timeout/.test(event.details)));
    config.requestTimeoutMs = 30000;
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    await vscode.commands.executeCommand("permabot.openChat");
  });

  test("Cancel aborts a request and settings remain available while generation is active", async function () {
    await vscode.commands.executeCommand("permabot.testing.newSession");
    const pending = vscode.commands.executeCommand("permabot.testing.submitPrompt", "Start a request that I will cancel.");
    await waitForCondition(() => mock.requestCount >= 17, "The cancellable request was not received.");
    await vscode.commands.executeCommand("permabot.openSettings");
    await vscode.commands.executeCommand("permabot.testing.cancel");
    await pending;
    const snapshot = await vscode.commands.executeCommand("permabot.testing.getSnapshot");
    assert.equal(snapshot.statusText, "Generation cancelled.");
    await waitForCondition(() => mock.abortedRequests >= 3, "The user cancellation must abort the active HTTP stream.");
    assert.ok(snapshot.audit.some(event =>
      ["Response stream interrupted", "Request connection failed"].includes(event.action) && event.status === "cancelled"
    ), "Cancellation must be recorded whether it occurs before or after response headers arrive.");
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
