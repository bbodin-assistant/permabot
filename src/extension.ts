import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import { compareVersions } from "./version";
import { createDefaultConfig, type Config } from "./config/config";
import type { Message, Change, PendingCommand, TerminalRun, Snapshot, ToolCall } from "./types";
import { getToolDefinitions, buildSystemPrompt } from "./agent/tools";
import { makeUnifiedDiff, hashContent } from "./workspace/diff";
import { createSettingsHtml, createChatHtml, createTerminalHtml } from "./webview/html";
import { WorkspaceFiles } from "./workspace/files";
import { isToolCallingUnsupported } from "./tool-support";
import { parseTextToolCalls } from "./tool-protocol";


const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOOL_ROUNDS = 8;
const EXCLUDED = new Set([".git", "node_modules", ".venv", "venv", "dist", "out", ".next"]);

let runtime: Permabot | undefined;

export function activate(context: vscode.ExtensionContext): void {
  runtime = new Permabot(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("permabot.chatView", runtime!, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.commands.registerCommand("permabot.openChat", () => runtime!.openChat()),
    vscode.commands.registerCommand("permabot.openConfiguration", () => runtime!.openConfiguration()),
    vscode.commands.registerCommand("permabot.openSettings", () => runtime!.openSettings()),
    vscode.commands.registerCommand("permabot.createConfiguration", () => runtime!.createConfiguration()),
    vscode.commands.registerCommand("permabot.stopCommand", () => runtime!.stopCommand()),
    vscode.commands.registerCommand("permabot.cancelRequest", () => runtime!.cancelCurrentOperation()),
    vscode.commands.registerCommand("permabot.checkForUpdates", () => runtime!.checkForUpdates(true))
  );

  // Reveal the Permabot view on startup unless the user disables auto-open.
  if (vscode.workspace.getConfiguration("permabot").get<boolean>("autoOpen", true)) {
    const autoOpenTimer = setTimeout(() => { void runtime?.openChat(); }, 750);
    context.subscriptions.push({ dispose: () => clearTimeout(autoOpenTimer) });
  }

  // Check once after startup; updates are always confirmed before installation.
  const updateTimer = setTimeout(() => { void runtime?.checkForUpdates(false); }, 10000);
  context.subscriptions.push({ dispose: () => clearTimeout(updateTimer) });

  // These commands are deliberately available only in the extension host test/development mode.
  if (context.extensionMode !== vscode.ExtensionMode.Production || process.env.PERMABOT_E2E === "1") {
    context.subscriptions.push(
      vscode.commands.registerCommand("permabot.testing.submitPrompt", (prompt: string) => runtime!.submitPrompt(prompt)),
      vscode.commands.registerCommand("permabot.testing.cancel", () => runtime!.cancelCurrentOperation()),
      vscode.commands.registerCommand("permabot.testing.getSnapshot", () => runtime!.snapshot()),
      vscode.commands.registerCommand("permabot.testing.newSession", () => runtime!.testingNewSession()),
      vscode.commands.registerCommand("permabot.testing.switchSession", (id: string) => runtime!.testingSwitchSession(id)),
      vscode.commands.registerCommand("permabot.testing.reloadSessions", () => runtime!.testingReloadSessions()),
      vscode.commands.registerCommand("permabot.testing.inspectModel", (model: string) => runtime!.testingInspectModel(model)),
      vscode.commands.registerCommand("permabot.testing.acceptChange", (id: string) => runtime!.acceptChange(id)),
      vscode.commands.registerCommand("permabot.testing.rejectChange", (id: string) => runtime!.rejectChange(id)),
      vscode.commands.registerCommand("permabot.testing.runCommand", (id: string) => runtime!.runCommand(id)),
      vscode.commands.registerCommand("permabot.testing.rejectCommand", (id: string) => runtime!.rejectCommand(id))
    );
  }
}

export function deactivate(): void {
  runtime?.dispose();
  runtime = undefined;
}

class Permabot {
  private chat?: vscode.WebviewPanel;
  private chatView?: vscode.WebviewView;
  private terminal?: vscode.WebviewPanel;
  private config?: Config;
  private root?: string;
  private workspace?: WorkspaceFiles;
  private messages: Message[] = [];
  private changes: Change[] = [];
  private commands: PendingCommand[] = [];
  private runs: TerminalRun[] = [];
  private conversation: any[] = [];
  private busy = false;
  private statusText = "Ready";
  private textToolMode = false;
  private reasoningEffortSupported = true;
  private modelSupportsReasoning = false;
  private contextWindowTokens?: number;
  private selfCheckComplete = false;
  private streamingMessage?: Message;
  private streamingThinkingMessage?: Message;
  private requestAbort?: AbortController;
  private activeRequest?: Promise<void>;
  private interruptedByNewMessage = false;
  private streamRenderTimer?: ReturnType<typeof setTimeout>;
  private activeProcess?: ChildProcessWithoutNullStreams;
  private cancelRequested = false;
  private readonly output = vscode.window.createOutputChannel("Permabot");
  private sessions: any[] = [];
  private activeSessionId = "";
  private audit: any[] = [];
  private persistPromise: Promise<void> = Promise.resolve();
  private settingsModelRequestId = 0;

  constructor(private readonly context: vscode.ExtensionContext) {
    const saved = context.workspaceState.get<any>("permabot.sessions.v1");
    if (saved && Array.isArray(saved.sessions) && saved.sessions.length) {
      this.sessions = saved.sessions;
      const active = this.sessions.find(item => item.id === saved.activeSessionId) ?? this.sessions[0];
      this.loadSession(active);
    } else this.createSession();
  }

  private createSession(title = "New chat"): void {
    if (this.activeSessionId) this.persistSessions();
    const now = new Date().toISOString();
    const session = { id: crypto.randomUUID(), title, createdAt: now, updatedAt: now, messages: [], conversation: [], changes: [], commands: [], runs: [], audit: [] };
    this.sessions.push(session);
    this.loadSession(session);
    this.persistSessions();
  }

  private loadSession(session: any): void {
    this.activeSessionId = session.id;
    this.messages = session.messages ?? [];
    this.conversation = session.conversation ?? [];
    this.changes = session.changes ?? [];
    this.commands = session.commands ?? [];
    this.runs = session.runs ?? [];
    this.audit = session.audit ?? [];
    this.streamingMessage = undefined;
    this.streamingThinkingMessage = undefined;
    this.statusText = "Ready";
  }

  private persistSessions(): void {
    if (!this.activeSessionId) return;
    const session = this.sessions.find(item => item.id === this.activeSessionId);
    if (session) Object.assign(session, { updatedAt: new Date().toISOString(), messages: this.messages, conversation: this.conversation, changes: this.changes, commands: this.commands, runs: this.runs, audit: this.audit });
    this.persistPromise = Promise.resolve(this.context.workspaceState.update("permabot.sessions.v1", { version: 1, activeSessionId: this.activeSessionId, sessions: this.sessions }));
  }

  private recordAudit(category: string, action: string, details: string, status = "completed"): void {
    const timestamp = new Date().toISOString();
    this.audit.push({ id: crypto.randomUUID(), timestamp, category, action, details, status });
    if (category !== "Self-check" && category !== "Model server") this.addMessage("status", category + ": " + action + " — " + details + " (" + status + ")", "muted");
    this.persistSessions();
  }

  async checkForUpdates(manual: boolean): Promise<void> {
    const enabled = vscode.workspace.getConfiguration("permabot.updates").get<boolean>("enabled", true);
    if (!enabled && !manual) return;
    const currentVersion = String(this.context.extension.packageJSON.version ?? "0.0.0");
    const apiUrl = "https://api.github.com/repos/bbodin-assistant/permabot/releases/latest";
    try {
      const response = await fetch(apiUrl, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": "Permabot-VSCode-Extension" }
      });
      if (response.status === 404) {
        if (manual) void vscode.window.showInformationMessage("No Permabot release has been published yet.");
        return;
      }
      if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status}.`);
      const release = await response.json() as {
        tag_name?: string;
        draft?: boolean;
        prerelease?: boolean;
        html_url?: string;
        assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
      };
      const latestVersion = String(release.tag_name ?? "").replace(/^v/, "");
      if (release.draft || release.prerelease || !latestVersion || compareVersions(latestVersion, currentVersion) <= 0) {
        if (manual) void vscode.window.showInformationMessage(`Permabot is up to date (v${currentVersion}).`);
        return;
      }
      const asset = release.assets?.find((item) =>
        item.name === `permabot-${latestVersion}.vsix` && typeof item.browser_download_url === "string"
      );
      if (!asset?.browser_download_url) {
        if (manual) void vscode.window.showWarningMessage(`Permabot v${latestVersion} is published, but its VSIX package is not attached yet.`);
        return;
      }
      const choice = await vscode.window.showInformationMessage(
        `Permabot v${latestVersion} is available (currently v${currentVersion}).`,
        "Install Update", "View Release", "Later"
      );
      if (choice === "View Release" && release.html_url) {
        await vscode.env.openExternal(vscode.Uri.parse(release.html_url));
        return;
      }
      if (choice !== "Install Update") return;

      const download = await fetch(asset.browser_download_url, {
        headers: { "User-Agent": "Permabot-VSCode-Extension" }
      });
      if (!download.ok) throw new Error(`Could not download update (HTTP ${download.status}).`);
      const bytes = Buffer.from(await download.arrayBuffer());
      if (asset.size && bytes.byteLength !== asset.size) throw new Error("Downloaded VSIX size does not match the GitHub release asset.");
      const tempFile = path.join(require("node:os").tmpdir(), `permabot-${latestVersion}-${crypto.randomUUID()}.vsix`);
      await fs.promises.writeFile(tempFile, bytes, { flag: "wx" });
      try {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", vscode.Uri.file(tempFile));
      } finally {
        await fs.promises.rm(tempFile, { force: true }).catch(() => undefined);
      }
      void vscode.window.showInformationMessage(`Permabot v${latestVersion} was passed to VS Code for installation. Reload the window if prompted.`);
    } catch (error) {
      this.output.appendLine(`Update check failed: ${error instanceof Error ? error.message : String(error)}`);
      if (manual) void vscode.window.showErrorMessage(`Permabot update check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async openChat(): Promise<void> {
    try {
      this.loadConfiguration();
    } catch (error) {
      this.config = undefined;
      this.addMessage("status", error instanceof Error ? error.message : String(error), "muted");
    }
    await vscode.commands.executeCommand("workbench.view.extension.permabot");
    if (!this.chatView && !this.chat) {
      // Fallback for hosts that do not resolve contributed views immediately.
      this.chat = vscode.window.createWebviewPanel(
        "permabot.chat", "Permabot", vscode.ViewColumn.One,
        { enableScripts: true, retainContextWhenHidden: true }
      );
      this.chat.webview.html = createChatHtml();
      this.chat.webview.onDidReceiveMessage((message) => this.onChatMessage(message));
      this.chat.onDidDispose(() => { this.chat = undefined; });
    } else if (this.chat) {
      this.chat.reveal(vscode.ViewColumn.One);
    }
    this.render();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.chatView = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = createChatHtml();
    view.webview.onDidReceiveMessage((message) => this.onChatMessage(message));
    view.onDidChangeVisibility(() => { if (view.visible) this.render(); });
    view.onDidDispose(() => { if (this.chatView === view) this.chatView = undefined; });
    this.render();
  }

  openConfiguration(): void {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showErrorMessage("Open a workspace before configuring Permabot.");
      return;
    }
    const uri = vscode.Uri.file(path.join(folder.uri.fsPath, ".permabot", "config.json"));
    void vscode.workspace.openTextDocument(uri).then(
      (document) => vscode.window.showTextDocument(document),
      () => vscode.window.showErrorMessage("Configuration file not found. Run “Permabot: Create Configuration” first.")
    );
  }

  async openMenu(): Promise<void> {
    if (!this.chat && !this.chatView) await this.openChat();
    this.render();
  }
  async openSettings(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showErrorMessage("Open a workspace before configuring Permabot.");
      return;
    }
    const file = path.join(folder.uri.fsPath, ".permabot", "config.json");
    let current: Config = this.defaultConfig();
    if (fs.existsSync(file)) {
      try { current = { ...current, ...JSON.parse(fs.readFileSync(file, "utf8")) } as Config; }
      catch (error) {
        const choice = await vscode.window.showErrorMessage(
          `Could not load .permabot/config.json: ${error instanceof Error ? error.message : String(error)}`,
          "Open JSON"
        );
        if (choice === "Open JSON") this.openConfiguration();
        return;
      }
    }
    const panel = vscode.window.createWebviewPanel(
      "permabot.settings", "Permabot Settings", vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.webview.onDidReceiveMessage(async (message) => {
      if (message.type === "close") { panel.dispose(); return; }
      if (message.type === "ready" || message.type === "refreshModels") { if (message.config) current = { ...current, ...message.config }; const requestId = Number.isInteger(message.requestId) ? message.requestId : ++this.settingsModelRequestId; this.settingsModelRequestId = Math.max(this.settingsModelRequestId, requestId); await this.loadModelsForSettings(panel, current, requestId); return; }
      if (message.type === "selectModel" && typeof message.model === "string") { if (message.config) current = { ...current, ...message.config }; current.model = message.model; await this.loadModelDetailsForSettings(panel, current, message.model, Number.isInteger(message.requestId) ? message.requestId : 0); return; }
      if (message.type !== "save") return;
      try {
        const value = message.config as Config;
        if (!value || value.provider !== "openai-compatible" ||
            typeof value.baseUrl !== "string" || !/^https?:\/\//i.test(value.baseUrl) ||
            typeof value.model !== "string" || !value.model.trim() ||
            typeof value.apiKeyEnv !== "string" ||
            typeof value.temperature !== "number" || !Number.isFinite(value.temperature) ||
            value.temperature < 0 || value.temperature > 2 ||
            typeof value.maxTokens !== "number" || !Number.isInteger(value.maxTokens) || value.maxTokens < 1 ||
            typeof value.requestTimeoutMs !== "number" || !Number.isInteger(value.requestTimeoutMs) || value.requestTimeoutMs < 1000 ||
            !["low", "medium", "high"].includes(value.reasoningEffort ?? "high")) {
          throw new Error("Check the provider, HTTP(S) base URL, model, and numeric settings.");
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const serialized = JSON.stringify(value, null, 2) + "\n";
        const temp = file + ".tmp";
        fs.writeFileSync(temp, serialized, { flag: "w" });
        fs.renameSync(temp, file);
        this.loadConfiguration();
        this.selfCheckComplete = false;
        await panel.webview.postMessage({ type: "saved" });
        void vscode.window.showInformationMessage("Permabot configuration saved.");
      } catch (error) {
        await panel.webview.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    });
    panel.webview.html = createSettingsHtml(current);
  }

  async createConfiguration(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { void vscode.window.showErrorMessage("Open a workspace before configuring Permabot."); return; }
    const file = path.join(folder.uri.fsPath, ".permabot", "config.json");
    if (fs.existsSync(file)) { void vscode.window.showInformationMessage("Permabot configuration already exists."); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(this.defaultConfig(), null, 2) + "\n", { flag: "wx" });
    const document = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(document);
  }

  testingNewSession(): void { this.createSession(); this.render(); }
  testingSwitchSession(id: string): void { const selected=this.sessions.find(item=>item.id===id); if(selected){this.persistSessions();this.loadSession(selected);this.render();} }
  async testingReloadSessions(): Promise<void> { await this.persistPromise; const saved=this.context.workspaceState.get<any>("permabot.sessions.v1"); if(saved&&Array.isArray(saved.sessions)){this.sessions=saved.sessions;const selected=this.sessions.find(item=>item.id===saved.activeSessionId)??this.sessions[0];if(selected)this.loadSession(selected);this.render();} }
  async testingInspectModel(model: string): Promise<any> { if (!this.config) throw new Error("Permabot is not configured."); return await this.inspectModel(this.config, model); }

  snapshot(): Snapshot {
    return {
      messages: this.messages.map((item) => ({ ...item })),
      sessions: this.sessions.map(({id,title,createdAt,updatedAt})=>({id,title,createdAt,updatedAt})), activeSessionId: this.activeSessionId, audit: this.audit.map(item=>({...item})),
      statusText: this.statusText,
      pendingChanges: this.changes.map(({ id, path: file, operation, diff, status }) => ({ id, path: file, operation, diff, status })),
      pendingCommands: this.commands.map(({ id, command, status }) => ({ id, command, status })),
      terminal: { visible: !!this.terminal, viewId: "permabot.terminal", runs: this.runs.map((run) => ({ ...run })) }
    };
  }

  async submitPrompt(prompt: string): Promise<void> {
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Prompt must not be empty.");
    if (this.hasPendingActions()) this.cancelPendingActionsForNewPrompt();
    while (this.busy) {
      this.interruptedByNewMessage = true;
      this.requestAbort?.abort();
      this.cancelPendingActionsForNewPrompt();
      const active = this.activeRequest;
      if (!active) throw new Error("The active Permabot operation could not be interrupted.");
      await active.catch(() => undefined);
    }
    if (!this.chat && !this.chatView) await this.openChat();
    if (!this.root) throw new Error("Open a workspace before starting a Permabot conversation.");
    if (!this.config) throw new Error("Permabot configuration is not available. Create or fix .permabot/config.json.");
    const task = this.executePrompt(prompt);
    this.activeRequest = task;
    try { await task; }
    finally { if (this.activeRequest === task) this.activeRequest = undefined; }
  }

  private async executePrompt(prompt: string): Promise<void> {
    this.busy = true;
    this.interruptedByNewMessage = false;
    this.requestAbort = new AbortController();
    this.streamingMessage = undefined;
    this.streamingThinkingMessage = undefined;
    this.messages.push({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), kind: "user", presentation: "normal", text: prompt });
    const activeSession=this.sessions.find(item=>item.id===this.activeSessionId);
    if(activeSession&&activeSession.title==="New chat")activeSession.title=prompt.trim().slice(0,48);
    this.conversation.push({ role: "user", content: prompt });
    this.messages.push({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), kind: "status", presentation: "muted", text: "Thinking…" });
    this.setStatus("Preparing request…");
    try {
      if (!this.selfCheckComplete) await this.runSelfCheck();
      if (this.requestAbort.signal.aborted) throw new DOMException("Request aborted", "AbortError");
      this.setStatus("Sending prompt to model server…");
      await this.agentLoop(this.requestAbort.signal);
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        this.setStatus("Request failed.");
        this.addMessage("final", error instanceof Error ? error.message : String(error), "normal");
      } else if (this.interruptedByNewMessage) {
        this.setStatus("Interrupted by a new message.");
      } else {
        this.setStatus("Generation cancelled.");
        this.addMessage("status", "Generation cancelled.", "muted");
      }
    } finally {
      this.busy = false;
      this.requestAbort = undefined;
      if (this.statusText.startsWith("Sending") || this.statusText.startsWith("Receiving") || this.statusText.startsWith("Waiting") || this.statusText.startsWith("Preparing")) this.setStatus("Ready");
      this.render();
    }
  }

  private cancelPendingActionsForNewPrompt(): void {
    for (const proposal of this.changes.filter(item => item.status === "pending")) {
      proposal.status = "cancelled";
      this.recordAudit("Approval", "File proposal cancelled", proposal.operation + " " + proposal.path, "superseded by new message");
      this.appendToolResult(proposal.toolCallId, { success: false, cancelled: true, reason: "Superseded by a new user message." });
    }
    for (const proposal of this.commands.filter(item => item.status === "pending")) {
      proposal.status = "cancelled";
      this.recordAudit("Command", "Command proposal cancelled", proposal.command, "superseded by new message; not executed");
      if (proposal.toolCallId.startsWith("manual:")) {
        this.conversation.push({ role: "user", content: "The proposed command was cancelled because a new user message interrupted the previous task. It was not executed: " + proposal.command });
      } else {
        this.appendToolResult(proposal.toolCallId, { success: false, cancelled: true, reason: "Superseded by a new user message." });
      }
    }
    this.render();
  }

  async acceptChange(id: string): Promise<void> {
    const proposal = this.changes.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending file change was not found.");
    const target = this.workspaceFiles().resolveWorkspacePath(proposal.path, true);
    const exists = fs.existsSync(target);
    if (proposal.operation === "create") {
      if (exists) throw new Error("Cannot create file: it already exists. Ask the agent to regenerate the proposal.");
    } else {
      this.recordAudit("Workspace", "File read for stale-change check", proposal.path + (exists ? " — reading current file hash" : " — file missing"));
      if (!exists || proposal.originalHash !== hashContent(fs.readFileSync(target, "utf8"))) {
        proposal.status = "failed";
        this.render();
        throw new Error("File changed after the proposal was created. Refusing to overwrite it; ask the agent to regenerate the proposal.");
      }
    }
    try {
      if (proposal.operation === "delete") fs.unlinkSync(target);
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, proposal.content ?? "", { flag: proposal.operation === "create" ? "wx" : "w" });
      }
      proposal.status = "applied";
      this.recordAudit("Workspace","File change applied",proposal.operation+" "+proposal.path);
      this.addMessage("status", `Applied ${proposal.operation} for ${proposal.path}.`, "muted");
    } catch (error) {
      proposal.status = "failed";
      throw error;
    } finally { this.render(); }
    this.appendToolResult(proposal.toolCallId, { success: true, path: proposal.path, status: "applied" });
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async rejectChange(id: string): Promise<void> {
    const proposal = this.changes.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending file change was not found.");
    proposal.status = "rejected";
    this.recordAudit("Approval","File change rejected",proposal.operation+" "+proposal.path,"rejected");
    this.render();
    this.appendToolResult(proposal.toolCallId, { success: false, rejected: true });
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async runCommand(id: string): Promise<void> {
    const proposal = this.commands.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending command was not found.");
    const cwd = this.workspaceFiles().resolveWorkspacePath(proposal.cwd || ".", true);
    proposal.status = "starting";
    this.recordAudit("Command","Command approved",JSON.stringify({command:proposal.command,cwd}),"approved");
    const run: TerminalRun = { command: proposal.command, output: "", stdout: "", stderr: "", cwd, exitCode: null, status: "starting" };
    this.runs.push(run);
    this.showTerminal();
    this.render();
    this.setStatus("Starting command: " + proposal.command);
    const result = await this.executeCommand(proposal.command, cwd, run);
    this.recordAudit("Command","Process finished",JSON.stringify({command:proposal.command,cwd,exitCode:result.exitCode,stdout:run.stdout,stderr:run.stderr,startedAt:run.startedAt,completedAt:run.completedAt}),result.status);
    this.setStatus("Command " + result.status + ": " + proposal.command);
    proposal.status = result.status;
    if (proposal.toolCallId.startsWith("manual:")) {
      this.conversation.push({ role: "user", content: "Permabot command result: " + JSON.stringify({ command: proposal.command, ...result, output: run.output }) + ". Continue the task using this verified result." });
    } else {
      this.appendToolResult(proposal.toolCallId, { ...result, output: run.output });
    }
    this.render();
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async rejectCommand(id: string): Promise<void> {
    const proposal = this.commands.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending command was not found.");
    proposal.status = "rejected";
    this.recordAudit("Command","Command proposal rejected",proposal.command,"rejected; not executed");
    this.setStatus("Command proposal rejected.");
    this.render();
    if (proposal.toolCallId.startsWith("manual:")) {
      this.conversation.push({ role: "user", content: "The proposed command was rejected by the user and was not executed: " + proposal.command });
    } else {
      this.appendToolResult(proposal.toolCallId, { success: false, rejected: true });
    }
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async acceptAllChanges(): Promise<void> {
    const ids = this.changes.filter((item) => item.status === "pending").map((item) => item.id);
    for (const id of ids) await this.acceptChange(id);
  }

  async rejectAllChanges(): Promise<void> {
    const ids = this.changes.filter((item) => item.status === "pending").map((item) => item.id);
    for (const id of ids) await this.rejectChange(id);
  }

  private appendToolResult(callId: string, result: unknown): void {
    const content = JSON.stringify({ callId, result });
    if (this.textToolMode) this.conversation.push({ role: "user", content: "Permabot tool result: " + content + ". Continue the task." });
    else this.conversation.push({ role: "tool", tool_call_id: callId, content });
  }

  private hasPendingActions(): boolean {
    return this.changes.some((item) => item.status === "pending") ||
      this.commands.some((item) => item.status === "pending");
  }

  stopCommand(): void {
    if (this.activeProcess) {
      this.cancelRequested = true;
      this.activeProcess.kill();
    }
  }

  cancelCurrentOperation(): void {
    if (this.busy && this.requestAbort) {
      this.interruptedByNewMessage = false;
      this.setStatus("Cancelling model request…");
      this.requestAbort.abort();
    }
    if (this.activeProcess) this.stopCommand();
    this.render();
  }

  dispose(): void {
    this.requestAbort?.abort();
    if (this.streamRenderTimer) clearTimeout(this.streamRenderTimer);
    this.activeProcess?.kill();
    this.chat?.dispose();
    this.terminal?.dispose();
    this.output.dispose();
  }

  private apiBaseUrl(config: Config): string { const base = config.baseUrl.replace(/\/+$/, ""); return base.endsWith("/v1") ? base : base + "/v1"; }
  private apiHeaders(config: Config): Record<string, string> { const headers: Record<string, string> = { "Content-Type": "application/json" }; const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined; if (key) headers.Authorization = "Bearer " + key; return headers; }
  private async inspectModel(config: Config, model: string): Promise<any> {
    const apiBase = this.apiBaseUrl(config); const root = apiBase.endsWith("/v1") ? apiBase.slice(0, -3) : apiBase; const headers = this.apiHeaders(config); let details: any = null; let source = ""; this.recordAudit("Model server","Model show request",JSON.stringify({model,endpoint:root+"/api/show"}),"running");
    try { const r = await fetch(root + "/api/show", { method: "POST", headers, signal: AbortSignal.timeout(8000), body: JSON.stringify({ model, verbose: true }) }); if (r.ok) { details = await r.json(); source = "POST /api/show"; } } catch {}
    if (!details) { try { const r = await fetch(apiBase + "/models/" + encodeURIComponent(model), { headers, signal: AbortSignal.timeout(8000) }); if (r.ok) { details = await r.json(); source = "GET /v1/models/{id}"; } } catch {} }
    const capabilities: string[] = []; const parameters: string[] = [];
    const hasFlag = (v: any): boolean => !!v && typeof v === "object" && Object.entries(v).some(([k,x]) => (/^(supports_reasoning|reasoning_supported|supports_thinking|thinking_supported)$/i.test(k) && x === true) || (typeof x === "object" && hasFlag(x)));
    const walk = (v: any): void => { if (!v || typeof v !== "object") return; for (const [k,x] of Object.entries(v)) { if ((k === "capabilities" || k === "supported_parameters" || k === "supportedParameters") && Array.isArray(x)) { for (const item of x) if (typeof item === "string") (k === "capabilities" ? capabilities : parameters).push(item.toLowerCase()); } else if (typeof x === "object") walk(x); } }; walk(details);
    return {
      details,
      source: source || "No model detail endpoint available",
      capabilities: [...new Set(capabilities)],
      supportedParameters: [...new Set(parameters)],
      supportsReasoning: capabilities.some(x => x === "reasoning" || x === "thinking") || parameters.includes("reasoning_effort") || hasFlag(details)
    };
  }
  private async loadModelsForSettings(panel: vscode.WebviewPanel, config: Config, requestId: number): Promise<void> {
    const url = this.apiBaseUrl(config) + "/models";
    this.recordAudit("Model server", "Settings model-list request", url, "running");
    try {
      const response = await fetch(url, { headers: this.apiHeaders(config), signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error("HTTP " + response.status + " " + (await response.text()).slice(0, 300));
      const payload = await response.json() as any;
      const entries = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : Array.isArray(payload) ? payload : [];
      const models = [...new Set(entries.map((item: any) => typeof item === "string" ? item : item?.id ?? item?.name).filter((id: unknown): id is string => typeof id === "string" && !!id.trim()))];
      this.recordAudit("Model server", "Settings model-list response", JSON.stringify({url,count:models.length,models}));
      await panel.webview.postMessage({type:"models",models,selected:config.model,requestId,baseUrl:config.baseUrl});
    } catch (error) {
      this.recordAudit("Model server", "Settings model-list failed", String(error), "failed");
      await panel.webview.postMessage({type:"modelsError",message:"Could not load models from " + url + ": " + String(error),requestId,selected:config.model});
    }
  }

  private async loadModelDetailsForSettings(panel: vscode.WebviewPanel, config: Config, model: string, requestId: number): Promise<void> {
    await panel.webview.postMessage({type:"modelDetailsLoading",model,requestId});
    try {
      const result = await this.inspectModel(config,model);
      const modelMetadata = this.findModelMetadata(result.details);
      const contextTokens = modelMetadata.contextTokens;
      this.recordAudit("Model server","Settings model-show response",JSON.stringify({model,source:result.source,supportsReasoning:result.supportsReasoning,capabilities:result.capabilities,supportedParameters:result.supportedParameters,modelMetadata}));
      await panel.webview.postMessage({type:"modelDetails",model,source:result.source,supportsReasoning:result.supportsReasoning,capabilities:result.capabilities,supportedParameters:result.supportedParameters,contextTokens,modelMetadata,requestId});
    } catch(error) {
      this.recordAudit("Model server","Settings model-show failed",String(error),"failed");
      await panel.webview.postMessage({type:"modelDetailsError",model,message:String(error),requestId});
    }
  }

  private findModelMetadata(details: any): any {
    const findKey = (wanted: string): any => {
      let found: any;
      const visit = (value: any): void => {
        if (!value || typeof value !== "object" || found !== undefined) return;
        for (const [key, item] of Object.entries(value)) {
          if (key.toLowerCase() === wanted.toLowerCase()) { found = item; return; }
        }
        for (const item of Object.values(value)) visit(item);
      };
      visit(details);
      return found;
    };
    const architecture = findKey("general.architecture") ?? details?.general?.architecture;
    const architectureInfo = typeof architecture === "string" ? findKey(architecture) : undefined;
    const contextValue = typeof architecture === "string" ? findKey(architecture + ".context_length") ?? architectureInfo?.context_length : undefined;
    const numeric = (value: any): number | undefined => {
      const parsed = typeof value === "number" ? value : (typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : NaN);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
    };
    const first = (...values: any[]): any => values.find(value => value !== undefined && value !== null && value !== "");
    return {
      architecture: typeof architecture === "string" ? architecture : undefined,
      contextTokens: numeric(contextValue),
      family: first(details?.details?.family, findKey("general.family"), findKey("family")),
      parameterSize: first(details?.details?.parameter_size, findKey("general.parameter_size"), findKey("parameter_size")),
      quantization: first(details?.details?.quantization_level, findKey("general.quantization_version"), findKey("quantization_level")),
      format: first(details?.details?.format, findKey("general.file_type"), findKey("format")),
      embeddingLength: numeric(typeof architecture === "string" ? findKey(architecture + ".embedding_length") : undefined),
      blockCount: numeric(typeof architecture === "string" ? findKey(architecture + ".block_count") : undefined)
    };
  }

  private async runSelfCheck(): Promise<void> {
    if (this.selfCheckComplete) return;
    this.contextWindowTokens = undefined;
    this.selfCheckComplete = true;
    this.setStatus("Running startup self-check…");
    this.recordAudit("Self-check","Started","Local environment and server capability checks");
    const report: string[] = [
      "Permabot self-check",
      "OS: " + os.type() + " " + os.release() + " (" + process.platform + "/" + process.arch + ")",
      "Workspace: " + (this.root ?? "not open"),
      "Local commands:"
    ];
    const cwd = this.root ?? process.cwd();
    const checks = [
      { name: "ls", command: "ls", args: ["-la"] },
      { name: "rg", command: "rg", args: ["--version"] },
      { name: "git", command: "git", args: ["--version"] },
      { name: "python", command: "python", args: ["--version"] },
      { name: "python3", command: "python3", args: ["--version"] }
    ];
    const commandResults = await Promise.all(checks.map(async check => {
      this.recordAudit("Self-check","Subprocess started",check.command+" "+check.args.join(" ")+" (cwd: "+cwd+")","running");
      const result = await new Promise<{ success: boolean; output: string }>(resolve => {
        let output = "";
        let settled = false;
        const child = spawn(check.command, check.args, { cwd, windowsHide: true });
        const finish = (success: boolean) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({ success, output: output.trim().slice(0, 4000) });
        };
        const timer = setTimeout(() => { child.kill(); finish(false); }, 3000);
        child.stdout.on("data", chunk => { output += String(chunk); });
        child.stderr.on("data", chunk => { output += String(chunk); });
        child.on("error", error => { output += error.message; finish(false); });
        child.on("close", code => finish(code === 0));
      });
      this.recordAudit("Self-check","Subprocess finished",check.command+" "+check.args.join(" ")+" — "+result.output,result.success?"completed":"failed");
      const firstLine = result.output.split(/\r?\n/)[0].slice(0, 100);
      return result.success ? check.name + (firstLine ? " " + firstLine : "") : undefined;
    }));
    const availableCommands = commandResults.filter((item): item is string => !!item);
    report.push("- Available local commands: " + (availableCommands.length ? availableCommands.join(", ") : "none detected"));
    const config = this.config;
    if (config) {
      try { const inspection = await this.inspectModel(config, config.model); this.modelSupportsReasoning = inspection.supportsReasoning; report.push("- Model: " + config.model + " · reasoning: " + (this.modelSupportsReasoning ? "supported" : "not advertised")); report.push("- Advertised capabilities: " + (inspection.capabilities.length ? inspection.capabilities.join(", ") : "none reported")); report.push("- Supported API parameters: " + (inspection.supportedParameters.length ? inspection.supportedParameters.join(", ") : "none reported")); const modelMetadata = this.findModelMetadata(inspection.details); const contextTokens = modelMetadata.contextTokens; this.contextWindowTokens = contextTokens; report.push("- Model architecture: " + (modelMetadata.architecture ?? "not reported")); report.push("- Model context window: " + (contextTokens ? contextTokens.toLocaleString() + " tokens" : "not reported")); if (modelMetadata.parameterSize) report.push("- Parameter size: " + modelMetadata.parameterSize); if (modelMetadata.quantization) report.push("- Quantization: " + modelMetadata.quantization); report.push("- Metadata source: " + inspection.source); this.recordAudit("Model server", "Model show response", JSON.stringify({model:config.model,source:inspection.source,supportsReasoning:inspection.supportsReasoning,capabilities:inspection.capabilities,supportedParameters:inspection.supportedParameters,details:inspection.details}), "completed"); } catch (error) { this.modelSupportsReasoning = false; this.contextWindowTokens = undefined; report.push("- Model details unavailable: " + String(error)); this.recordAudit("Model server","Model show failed",String(error),"failed"); }
      const base = config.baseUrl.replace(/\/+$/, "");
      const apiBase = base.endsWith("/v1") ? base : base + "/v1";
      const modelsUrl = apiBase + "/models";
      const chatUrl = apiBase + "/chat/completions";
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
      if (apiKey) headers.Authorization = "Bearer " + apiKey;
      report.push("Model server:");
      try {
        this.recordAudit("Model server","Model listing request",modelsUrl,"running");
        const response = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
        if (!response.ok) { report.push("- Model listing: HTTP " + response.status); this.recordAudit("Model server","Model listing response","HTTP "+response.status,"failed"); }
        else {
          const payload = await response.json() as { data?: Array<{ id?: string }> };
          const models = Array.isArray(payload.data) ? payload.data.map(item => item.id).filter((id): id is string => !!id) : [];
          report.push("- Model listing: available (" + models.length + " model(s))");
          this.recordAudit("Model server","Model listing response",JSON.stringify({url:modelsUrl,count:models.length,models}),"completed");

          report.push("- Configured model " + config.model + ": " + (models.length ? (models.includes(config.model) ? "listed" : "not listed") : "not verifiable"));
        }
      } catch (error) { report.push("- Model listing failed: " + (error instanceof Error ? error.message : String(error))); }
      try {
        this.recordAudit("Model server","Capability probe request",chatUrl,"running");
        const response = await fetch(chatUrl, {
          method: "POST", headers, signal: AbortSignal.timeout(12000),
          body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: "Reply OK. Do not call tools." }],
            tools: [{ type: "function", function: { name: "permabot_probe", description: "Capability probe", parameters: { type: "object", properties: {} } } }],
            tool_choice: "auto", stream: true, max_tokens: 1 })
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 500);
          this.recordAudit("Model server","Capability probe response",JSON.stringify({url:chatUrl,status:response.status,detail:detail.slice(0,300)}),"failed");
          if (response.status === 400 && isToolCallingUnsupported(detail)) {
            this.textToolMode = true;
            report.push("- API tool calling: unsupported; enabled local text-command fallback");
          } else report.push("- Chat/feature probe: HTTP " + response.status + " (" + detail + ")");
        } else {
          const contentType = response.headers.get("content-type") ?? "";
          this.recordAudit("Model server","Capability probe response",JSON.stringify({url:chatUrl,status:response.status,contentType}),"completed");
          report.push("- Chat completions: available");
          report.push("- Streaming: " + (contentType.includes("text/event-stream") ? "SSE available" : (contentType || "unknown response type")));
          report.push("- API tool calling: request accepted");
          await response.body?.cancel().catch(() => undefined);
        }
      } catch (error) { report.push("- Chat/feature probe failed: " + (error instanceof Error ? error.message : String(error))); }
    }
    this.recordAudit("Self-check","Completed","Self-check report generated");
    const summary = report.filter(line => line !== "Local commands:" && line !== "Model server:").join("\n");
    this.conversation.push({ role: "system", content: "Environment and server self-check results, verified by Permabot. Use these facts when planning work:\n" + summary });
    this.addMessage("status", summary, "muted");
    this.setStatus("Startup self-check complete.");
  }
  private workspaceFiles(): WorkspaceFiles {
    if (!this.workspace) throw new Error("No workspace is open.");
    return this.workspace;
  }

  private defaultConfig(): Config {
    const settings = vscode.workspace.getConfiguration("permabot");
    return createDefaultConfig({
      baseUrl: settings.get<string>("baseUrl", "http://localhost:8000/v1"),
      apiKeyEnv: settings.get<string>("apiKeyEnv", "PERMABOT_API_KEY"),
      model: settings.get<string>("model", "your-model-id"),
      temperature: settings.get<number>("temperature", 0.2),
      maxTokens: settings.get<number>("maxTokens", 8192),
      requestTimeoutMs: settings.get<number>("requestTimeoutMs", 120000),
      reasoningEffort: settings.get<"low" | "medium" | "high">("reasoningEffort", "high")
    });
  }

  private loadConfiguration(): void {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { this.root = undefined; this.workspace = undefined; this.config = undefined; return; }
    this.root = fs.realpathSync(folder.uri.fsPath);
    this.workspace = new WorkspaceFiles(this.root);
    const configPath = path.join(this.root, ".permabot", "config.json");
    if (!fs.existsSync(configPath)) {
      this.config = undefined;
      this.addMessage("status", "Configuration missing. Create .permabot/config.json with “Permabot: Create Configuration”.", "muted");
      return;
    }
    let parsed: Config;
    try {
      parsed = { ...this.defaultConfig(), ...JSON.parse(fs.readFileSync(configPath, "utf8")) } as Config;
    }
    catch (error) { throw new Error(`Invalid .permabot/config.json: ${String(error)}`); }
    if (parsed.provider !== "openai-compatible" || typeof parsed.baseUrl !== "string" || !/^https?:\/\//i.test(parsed.baseUrl) || typeof parsed.model !== "string" || !parsed.model.trim()) {
      throw new Error("Invalid Permabot configuration. Set provider to openai-compatible and provide a valid baseUrl and model.");
    }
    this.config = parsed;
  }

  private explicitCommandFromLatestPrompt(): string | undefined {
    const latestMessage = [...this.messages].reverse().find((message) => message.kind === "user");
    if (latestMessage?.commandHandled) return undefined;
    const latest = latestMessage?.text ?? "";
    if (!/\b(?:run|execute)\b/i.test(latest)) return undefined;
    const match = latest.match(/\b(?:run|execute)\s+(?:the\s+)?(?:command\s+)?[\"'\x60]([^\"'\x60]+)[\"'\x60]/i);
    return match?.[1]?.trim() || undefined;
  }

  private async agentLoop(signal: AbortSignal): Promise<void> {
    let protocolRepairAttempts = 0;
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const result = await this.chatCompletion(signal);
      if (result.protocolError) {
        this.recordAudit("Validation", "Malformed tool protocol rejected", result.protocolError, "blocked");
        if (protocolRepairAttempts < 1) {
          protocolRepairAttempts++;
          this.addMessage("status", "The model returned an invalid tool payload. No action was taken. Asking it once to correct the format…", "muted");
          this.conversation.push({ role: "assistant", content: result.rawContent ?? result.content });
          this.conversation.push({ role: "user", content: "FORMAT VALIDATION FAILED: " + result.protocolError + " Retry the requested action using exactly one complete valid <permabot_tool>{\"name\":\"TOOL_NAME\",\"arguments\":{...}}</permabot_tool> block with valid JSON and required arguments. Do not claim the action was performed. If you cannot produce a valid call, explain why without a tool marker." });
          this.recordAudit("Validation", "Format-repair retry requested", "One bounded correction attempt; no tool executed before validation.", "retry");
          continue;
        }
        this.addMessage("final", "I could not produce a valid tool request after one format-correction attempt. No workspace action was performed. Please retry or clarify the requested file operation.", "normal");
        this.setStatus("Stopped: invalid tool format; no action taken.");
        return;
      }
      if (!result.toolCalls.length) {
        const latestPromptForText = [...this.messages].reverse().find(message => message.kind === "user")?.text ?? "";
        const suspiciousToolText = /permabot_tool|\b(?:list_files|read_file|search_files|propose_command|propose_file_change)\b/i.test(result.content);
        const promptNeedsNoTools = !/\b(file|folder|directory|workspace|code|project|repository|repo|read|open|list|search|find|inspect|show|edit|change|create|delete|write|run|execute|command|test|build|install|git|terminal)\b/i.test(latestPromptForText);
        if (suspiciousToolText && promptNeedsNoTools) {
          this.recordAudit("Policy", "Tool-like assistant text suppressed", result.content.slice(0,300), "blocked");
          if (this.streamingMessage) { this.messages = this.messages.filter(message => message !== this.streamingMessage); this.streamingMessage = undefined; }
          const direct = /\bwho are you\b|\bwhat are you\b/i.test(latestPromptForText)
            ? "I am Permabot, a VS Code coding assistant. I can answer questions and, when asked, inspect workspace files, propose file changes, and run approved shell commands."
            : "I can answer that directly. I will only inspect the workspace when you ask me to.";
          this.conversation.push({ role: "assistant", content: direct });
          this.addMessage("final", direct, "normal");
          this.setStatus("Completed. No workspace tools were run.");
          return;
        }
        const explicitCommand = this.explicitCommandFromLatestPrompt();
        if (explicitCommand) this.recordAudit("Command", "Explicit command request recognized", explicitCommand, "awaiting approval");
        if (explicitCommand) {
          if (this.streamingMessage) {
            this.messages = this.messages.filter((message) => message !== this.streamingMessage);
            this.streamingMessage = undefined;
          }
          const latestUserMessage = [...this.messages].reverse().find(message => message.kind === "user");
          if (latestUserMessage) latestUserMessage.commandHandled = true;
          const id = crypto.randomUUID();
          this.commands.push({ id, command: explicitCommand, cwd: ".", explanation: "Prepared from your explicit request. Review the command before running it.", status: "pending", toolCallId: "manual:" + id, toolName: "propose_command", toolArguments: JSON.stringify({ command: explicitCommand, cwd: "." }) });
          this.recordAudit("Command", "Command proposed", JSON.stringify({command:explicitCommand,cwd:"."}), "pending approval");
          this.setStatus("Waiting for your approval to run: " + explicitCommand);
          this.render();
          return;
        }
      }
      if (result.toolCalls.length) {
        const latestPrompt = [...this.messages].reverse().find(message => message.kind === "user")?.text ?? "";
        const requiresWorkspaceAction = /\b(file|folder|directory|workspace|code|project|repository|repo|read|open|list|search|find|inspect|show|edit|change|create|delete|write|run|execute|command|test|build|install|git|terminal)\b/i.test(latestPrompt);
        if (!requiresWorkspaceAction) {
          this.recordAudit("Policy", "Irrelevant tool calls blocked", result.toolCalls.map(call => call.function.name).join(", "), "blocked");
          if (this.streamingMessage) { this.messages = this.messages.filter(message => message !== this.streamingMessage); this.streamingMessage = undefined; }
          const direct = /\bwho are you\b|\bwhat are you\b/i.test(latestPrompt)
            ? "I am Permabot, a VS Code coding assistant. I can answer questions and, when asked, inspect workspace files, propose file changes, and run approved shell commands."
            : (result.content || "I can answer that directly. I will only inspect the workspace when you ask me to.");
          this.conversation.push({ role: "assistant", content: direct });
          this.addMessage("final", direct, "normal");
          this.setStatus("Completed. No workspace tools were run.");
          return;
        }
        this.setStatus("Processing " + result.toolCalls.length + " requested tool call(s)…");
        if (this.textToolMode) {
          const markers = result.toolCalls.map((call) => "<permabot_tool>" + JSON.stringify({
            name: call.function.name, arguments: JSON.parse(call.function.arguments || "{}")
          }) + "</permabot_tool>").join("\\n");
          this.conversation.push({ role: "assistant", content: [result.content, markers].filter(Boolean).join("\\n") });
        } else {
          this.conversation.push({ role: "assistant", content: result.content || null, tool_calls: result.toolCalls });
        }
        let hasPending = false;
        for (const call of result.toolCalls) {
          this.recordAudit("Tool", "Tool call started", call.function.name + " " + call.function.arguments, "running");
          if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
          const outcome = await this.handleToolCall(call);
          if (signal.aborted) throw new DOMException("Request aborted", "AbortError");
          this.recordAudit("Tool", "Tool call finished", call.function.name + " — " + (outcome === "pending" ? "awaiting approval" : (outcome && typeof outcome === "object" && "error" in outcome ? String(outcome.error) : "completed")), outcome === "pending" ? "pending approval" : (outcome && typeof outcome === "object" && "error" in outcome ? "failed" : "completed"));
          if (outcome === "pending") {
            hasPending = true;
            continue;
          }
          this.appendToolResult(call.id, outcome);
        }
        if (hasPending) { this.render(); return; }
        continue;
      }
      if (result.content) {
        this.setStatus("Finalizing response…");
        this.conversation.push({ role: "assistant", content: result.content });
        if (this.streamingMessage) {
          this.streamingMessage.text = result.content;
          this.streamingMessage.completedAt = new Date().toISOString();
          this.streamingMessage = undefined;
          this.render();
        } else {
          this.addMessage("final", result.content, "normal");
        }
      }
      this.setStatus("Completed.");
      return;
    }
    throw new Error("Agent stopped after reaching the maximum tool-call rounds.");
  }

  private async resumeAgent(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.interruptedByNewMessage = false;
    this.setStatus("Sending tool results to model server…");
    this.addMessage("status", "Continuing…", "muted");
    this.requestAbort = new AbortController();
    const task = (async () => {
      try { await this.agentLoop(this.requestAbort!.signal); }
      catch (error) {
        if (error instanceof Error && error.name === "AbortError" && this.interruptedByNewMessage) this.setStatus("Interrupted by a new message.");
        else this.addMessage("final", error instanceof Error ? error.message : String(error), "normal");
      }
      finally { this.busy = false; this.requestAbort = undefined; this.render(); }
    })();
    this.activeRequest = task;
    try { await task; }
    finally { if (this.activeRequest === task) this.activeRequest = undefined; }
  }

  private async chatCompletion(signal: AbortSignal, timeoutRetries = 1): Promise<{ content: string; toolCalls: ToolCall[]; protocolError?: string; rawContent?: string }> {
    if (!this.config) throw new Error("Permabot is not configured. Create .permabot/config.json.");
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = base.endsWith("/v1") ? base + "/chat/completions" : base + "/v1/chat/completions";
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
    const apiKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const requestTimeoutMs = this.config.requestTimeoutMs ?? 120000;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("Model request timed out", "TimeoutError"));
    }, requestTimeoutMs);
    this.setStatus("Waiting for response from model server…");
    let response: Response;
    const requestStartedAt = new Date().toISOString();
    const requestMessages = [{ role: "system", content: buildSystemPrompt(this.textToolMode) }, ...this.conversation];
    // The model server is authoritative for prompt tokenization and context overflow.
    // Do not approximate token counts from UTF-8 bytes; that is model- and template-dependent.
    const responseTokenLimit = this.config.maxTokens ?? 8192;
    const requestPayload = {
      model: this.config.model, messages: requestMessages,
      ...(this.textToolMode ? {} : { tools: getToolDefinitions(), tool_choice: "auto" }), stream: true,
      temperature: this.config.temperature ?? 0.2, max_tokens: responseTokenLimit,
      ...(this.reasoningEffortSupported && this.modelSupportsReasoning ? { reasoning_effort: this.config.reasoningEffort ?? "high" } : {})
    };
    const requestBody = JSON.stringify(requestPayload);
    this.addMessage("request", JSON.stringify({ method: "POST", endpoint: url, headers: { "Content-Type": "application/json", "Accept": "text/event-stream", "Authorization": apiKey ? "Bearer [REDACTED]" : "(not set)" }, body: requestBody }, null, 2), "muted");
    this.recordAudit("Model", "Request started", JSON.stringify({endpoint:url,model:this.config.model,reasoningEffort:this.reasoningEffortSupported?(this.config.reasoningEffort??"high"):"server-default (parameter unsupported)",toolMode:this.textToolMode?"text-protocol":"native"}), "running");
    try {
      response = await fetch(url, {
        method: "POST", headers, signal: controller.signal,
        body: requestBody
      });
    } catch (error) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      this.recordAudit("Model", "Request connection failed", String(error), timedOut ? "timed out" : controller.signal.aborted ? "cancelled" : "failed");
      if (timedOut && !signal.aborted && timeoutRetries > 0) {
        this.recordAudit("Model", "Request retry", "The model server did not respond before the configured timeout; retrying the same request once.", "retrying");
        return await this.chatCompletion(signal, timeoutRetries - 1);
      }
      if (timedOut && !signal.aborted) throw new Error("Model request timed out after " + requestTimeoutMs + " ms; the single automatic retry also timed out.");
      if (controller.signal.aborted) throw new DOMException("Request aborted", "AbortError");
      throw new Error(`Could not connect to the configured model server: ${String(error)}`);
    }
    if (!response.ok) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      const errorBody = (await response.text()).slice(0, 2000);
      this.recordAudit("Model", "Request rejected", JSON.stringify({endpoint:url,httpStatus:response.status,elapsedMs:Date.now()-Date.parse(requestStartedAt),detail:errorBody.slice(0,500)}), "failed");
      if (response.status === 400 && this.reasoningEffortSupported && /reasoning_effort|reasoning effort/i.test(errorBody) && /unsupported|unknown|unrecognized|not allowed|extra field/i.test(errorBody)) {
        this.reasoningEffortSupported = false;
        this.addMessage("status", "The model server rejected reasoning_effort. Retrying with the server default; the requested effort could not be enforced.", "muted");
        this.recordAudit("Model", "Reasoning effort unsupported", errorBody.slice(0,500), "fallback");
        return await this.chatCompletion(signal);
      }
      if (response.status === 400 && !this.textToolMode && isToolCallingUnsupported(errorBody)) {
        this.textToolMode = true;
        this.addMessage("status", "This model rejects API tool definitions. Permabot is switching to its text-command protocol and retrying without tools.", "muted");
        return await this.chatCompletion(signal);
      }
      throw new Error(`Model server returned HTTP ${response.status}: ${errorBody.slice(0, 1000)}`);
    }
    if (!response.body) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      throw new Error("Model server returned an empty streaming response.");
    }
    this.recordAudit("Model", "Response accepted", JSON.stringify({endpoint:url,httpStatus:response.status,contentType:response.headers.get("content-type"),elapsedMs:Date.now()-Date.parse(requestStartedAt)}));
    this.setStatus("Receiving response from model server…");
    let content = "";
    let thinkingText = "";
    const calls = new Map<number, ToolCall>();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() ?? "";
        for (const event of events) {
          const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          if (!data || data === "[DONE]") continue;
          let payload: any;
          try { payload = JSON.parse(data); } catch { continue; }
          const delta = payload.choices?.[0]?.delta ?? {};
          const thinking = delta.reasoning_content ?? delta.reasoning;
          if (typeof thinking === "string" && thinking) { thinkingText += thinking; this.updateStreamingThinking(thinking); }
          if (typeof delta.content === "string" && delta.content) {
            content += delta.content;
            if (content.includes("<permabot_tool>")) { if (this.streamingMessage) { this.messages = this.messages.filter(message => message !== this.streamingMessage); this.streamingMessage = undefined; } }
            else this.updateStreamingFinal(content);
          }
          for (const part of delta.tool_calls ?? []) {
            const index = Number(part.index ?? 0);
            let call = calls.get(index);
            if (!call) {
              call = { id: part.id ?? `call-${index}`, type: "function", function: { name: "", arguments: "" } };
              calls.set(index, call);
            }
            if (part.id) call.id = part.id;
            if (part.function?.name) call.function.name += part.function.name;
            if (part.function?.arguments) call.function.arguments += part.function.arguments;
          }
        }
      }
    } catch (error) {
      this.recordAudit("Model", "Response stream interrupted", String(error), timedOut ? "timed out" : signal.aborted || controller.signal.aborted ? "cancelled" : "failed");
      if (timedOut && !signal.aborted && timeoutRetries > 0) {
        if (this.streamingMessage) this.messages = this.messages.filter(message => message !== this.streamingMessage);
        if (this.streamingThinkingMessage) this.messages = this.messages.filter(message => message !== this.streamingThinkingMessage);
        this.streamingMessage = undefined;
        this.streamingThinkingMessage = undefined;
        this.recordAudit("Model", "Request retry", "The model stream stalled beyond the configured timeout; retrying the same request once.", "retrying");
        return await this.chatCompletion(signal, timeoutRetries - 1);
      }
      if (timedOut && !signal.aborted) throw new Error("Model response stream timed out after " + requestTimeoutMs + " ms; the single automatic retry also timed out.");
      if (signal.aborted || controller.signal.aborted) throw new DOMException("Request aborted", "AbortError");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
    this.recordAudit("Model", "Response stream completed", JSON.stringify({elapsedMs:Date.now()-Date.parse(requestStartedAt),reasoningBytes:Buffer.byteLength(thinkingText,"utf8"),answerBytes:Buffer.byteLength(content,"utf8"),toolCalls:calls.size}));
    if (this.streamingThinkingMessage) this.streamingThinkingMessage.completedAt = new Date().toISOString();
    else this.addMessage("status", "The model server did not return a separate reasoning field for this response.", "muted");
    if (this.textToolMode || content.includes("<permabot_tool>")) {
      const parsed = parseTextToolCalls(content);
      if (parsed.protocolError) return { content: parsed.content, rawContent: content, toolCalls: [], protocolError: parsed.protocolError };
      if (parsed.toolCalls.length) { content = parsed.content; if (content.trim()) this.updateStreamingFinal(content); }
      return { content, toolCalls: parsed.toolCalls };
    }
    return { content, toolCalls: [...calls.values()] };
  }

  private async handleToolCall(call: ToolCall): Promise<any> {
    let args: any;
    try { args = JSON.parse(call.function.arguments || "{}"); }
    catch { return { error: "Tool arguments were not valid JSON." }; }
    try {
      const requiredString = (key: string): boolean => typeof args[key] === "string" && args[key].trim().length > 0;
      const optionalString = (key: string): boolean => args[key] === undefined || typeof args[key] === "string";
      const validationErrors: string[] = [];
      if (!args || typeof args !== "object" || Array.isArray(args)) return { error: "Tool arguments must be a JSON object." };
      const allowedKeys: Record<string, string[]> = { list_files: ["path"], read_file: ["path"], search_files: ["query"], propose_file_change: ["path","operation","content"], propose_command: ["command","cwd","explanation"] };
      const allowed = allowedKeys[call.function.name];
      if (allowed && Object.keys(args).some(key => !allowed.includes(key))) validationErrors.push("unknown argument(s): " + Object.keys(args).filter(key => !allowed.includes(key)).join(", "));
      if (call.function.name === "list_files" && !optionalString("path")) validationErrors.push("path must be a string");
      if (call.function.name === "read_file" && !requiredString("path")) validationErrors.push("path is required and must be a non-empty string");
      if (call.function.name === "search_files" && !requiredString("query")) validationErrors.push("query is required and must be a non-empty string");
      if (call.function.name === "propose_file_change") { if (!requiredString("path")) validationErrors.push("path is required"); if (!["create", "update", "delete"].includes(args.operation)) validationErrors.push("operation must be create, update, or delete"); if (args.operation !== "delete" && typeof args.content !== "string") validationErrors.push("content must be a string for create/update"); }
      if (call.function.name === "propose_command") { if (!requiredString("command")) validationErrors.push("command is required"); if (!optionalString("cwd") || !optionalString("explanation")) validationErrors.push("cwd and explanation must be strings when provided"); }
      if (validationErrors.length) { const error = "Tool validation failed: " + validationErrors.join("; "); this.recordAudit("Validation", "Tool arguments rejected", call.function.name + ": " + error, "blocked"); return { error }; }
      if (!["list_files","read_file","search_files","propose_file_change","propose_command"].includes(call.function.name)) { const error = "Unknown tool name: " + call.function.name; this.recordAudit("Validation","Unknown tool rejected",error,"blocked"); return { error }; }
      switch (call.function.name) {
        case "list_files": { const p=String(args.path??"."); this.setStatus("Listing directory: "+p); const files=this.workspaceFiles().listFiles(p); this.recordAudit("Workspace","Directory listing",JSON.stringify({path:p,count:files.length,entries:files.slice(0,100),truncated:files.length>100})); return { files }; }
        case "read_file": { const p=String(args.path??""); this.setStatus("Reading file: "+p); const content=this.workspaceFiles().readFile(p); this.recordAudit("Workspace","File read",p+" — "+Buffer.byteLength(content,"utf8")+" bytes"); return { content }; }
        case "search_files": { const q=String(args.query??""); this.setStatus("Searching workspace: "+q); const matches=this.workspaceFiles().searchFiles(q); this.recordAudit("Workspace","File search",JSON.stringify({query:q,matchCount:matches.length,matches:matches.slice(0,100),truncated:matches.length>100})); return { matches }; }
        case "propose_file_change": {
          const relative = String(args.path ?? "");
          const operation = args.operation;
          if (!["create", "update", "delete"].includes(operation)) throw new Error("Unsupported file operation.");
          const target = this.workspaceFiles().resolveWorkspacePath(relative, true);
          const exists = fs.existsSync(target);
          if (operation === "create" && exists) throw new Error("Cannot propose create: file already exists.");
          if (operation !== "create" && !exists) throw new Error("Cannot update or delete a file that does not exist.");
          const original = exists ? fs.readFileSync(target, "utf8") : null;
          if(exists)this.recordAudit("Workspace","File read for change proposal",relative+" — "+Buffer.byteLength(original??"","utf8")+" bytes");
          if (exists && Buffer.byteLength(original!, "utf8") > MAX_FILE_BYTES) throw new Error("File is too large to edit.");
          if (typeof args.content !== "string" && operation !== "delete") throw new Error("File content must be a string.");
          const proposed = operation === "delete" ? null : String(args.content);
          const change: Change = {
            id: crypto.randomUUID(), path: relative.replace(/\\/g, "/"), operation,
            original, content: proposed, originalHash: original === null ? null : hashContent(original),
            diff: makeUnifiedDiff(relative, original, proposed), status: "pending",
            toolCallId: call.id, toolName: call.function.name, toolArguments: call.function.arguments
          };
          this.changes.push(change);
          this.recordAudit("Approval","File change proposed",operation+" "+relative,"pending approval");
          return "pending";
        }
        case "propose_command": {
          const latestUserMessage = [...this.messages].reverse().find(message => message.kind === "user");
          if (latestUserMessage) latestUserMessage.commandHandled = true;
          const command = String(args.command ?? "");
          this.setStatus("Preparing command for approval…");
          if (!command.trim()) throw new Error("Command must not be empty.");
          const cwd = String(args.cwd ?? ".");
          this.workspaceFiles().resolveWorkspacePath(cwd, true);
          const pending: PendingCommand = {
            id: crypto.randomUUID(), command, cwd, explanation: String(args.explanation ?? ""),
            status: "pending", toolCallId: call.id, toolName: call.function.name, toolArguments: call.function.arguments
          };
          this.commands.push(pending);
          this.recordAudit("Command","Command proposed",JSON.stringify({command,cwd}),"pending approval");
          this.setStatus("Waiting for your approval to run: " + command);
          return "pending";
        }
        default: return { error: `Unknown tool: ${call.function.name}` };
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  private async executeCommand(command: string, cwd: string, run: TerminalRun): Promise<{ status: "completed" | "failed" | "cancelled"; exitCode: number | null }> {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (status: "completed" | "failed" | "cancelled", code: number | null) => {
        if (settled) return;
        settled = true;
        run.status = status;
        run.exitCode = code;
        run.completedAt = new Date().toISOString();
        this.activeProcess = undefined;
        this.render();
        resolve({ status, exitCode: code });
      };
      try {
        const child = spawn(command, { cwd, shell: true, windowsHide: true });
        this.activeProcess = child;
        child.once("spawn", () => { run.status = "running"; run.startedAt = new Date().toISOString(); this.setStatus("Running command: " + command); this.recordAudit("Command", "Process spawned", JSON.stringify({command,cwd,startedAt:run.startedAt}), "running"); this.render(); });
        this.cancelRequested = false;
        child.stdout.on("data", (chunk: Buffer) => { const value=chunk.toString(); run.stdout=(run.stdout??"")+value; run.output += value; this.renderTerminal(); });
        child.stderr.on("data", (chunk: Buffer) => { const value=chunk.toString(); run.stderr=(run.stderr??"")+value; run.output += value; this.renderTerminal(); });
        child.on("error", (error) => { run.stderr = (run.stderr ?? "") + error.message; run.output += error.message; finish("failed", null); });
        child.on("close", (code, signal) => {
          if (this.cancelRequested) finish("cancelled", code);
          else if (signal) finish("failed", code);
          else finish(code === 0 ? "completed" : "failed", code);
        });
      } catch (error) { run.stderr = (run.stderr ?? "") + String(error); run.output += String(error); finish("failed", null); }
    });
  }

  private showTerminal(): void {
    if (!this.terminal) {
      this.terminal = vscode.window.createWebviewPanel("permabot.terminal", "Permabot Terminal", vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      this.terminal.webview.html = createTerminalHtml();
      this.terminal.webview.onDidReceiveMessage((message) => {
        if (message.type === "stop") this.stopCommand();
      });
      this.terminal.onDidDispose(() => { this.terminal = undefined; });
    } else this.terminal.reveal(vscode.ViewColumn.Beside);
    this.renderTerminal();
  }

  private async onChatMessage(message: any): Promise<void> {
    try {
      if (message.type === "ready") { this.render(); return; }
      if (message.type === "newSession") { this.createSession(); this.render(); return; }
      if (message.type === "switchSession") { if(this.busy){this.addMessage("status","Cannot switch sessions while a request or command is active.","muted");return;} const selected=this.sessions.find(x=>x.id===String(message.id)); if(selected){this.persistSessions();this.loadSession(selected);} this.render(); return; }
      if (message.type === "renameSession") { const active=this.sessions.find(x=>x.id===this.activeSessionId); if(active){const title=await vscode.window.showInputBox({prompt:"Rename chat session",value:active.title});if(title&&title.trim())active.title=title.trim().slice(0,80);} this.persistSessions(); this.render(); return; }
      if (message.type === "deleteSession") { const confirm=await vscode.window.showWarningMessage("Delete this chat session and its history?",{modal:true},"Delete"); if(confirm!=="Delete")return; if(this.sessions.length>1){this.persistSessions();this.sessions=this.sessions.filter(x=>x.id!==this.activeSessionId);this.loadSession(this.sessions[0]);}else {this.messages=[];this.conversation=[];this.changes=[];this.commands=[];this.runs=[];this.audit=[];const current=this.sessions[0];current.title="New chat";current.createdAt=new Date().toISOString();this.persistSessions();}this.persistSessions();this.render();return; }
      if (message.type === "submit") await this.submitPrompt(String(message.prompt ?? ""));
      else if (message.type === "cancel") this.cancelCurrentOperation();
      else if (message.type === "settings") await this.openSettings();
      else if (message.type === "updates") await this.checkForUpdates(true);
      else if (message.type === "accept") await this.acceptChange(String(message.id));
      else if (message.type === "reject") await this.rejectChange(String(message.id));
      else if (message.type === "run") await this.runCommand(String(message.id));
      else if (message.type === "rejectCommand") await this.rejectCommand(String(message.id));
      else if (message.type === "acceptAll") await this.acceptAllChanges();
      else if (message.type === "rejectAll") await this.rejectAllChanges();
      else if (message.type === "cancel") this.requestAbort?.abort();
      else if (message.type === "stop") this.stopCommand();
    } catch (error) { this.addMessage("status", error instanceof Error ? error.message : String(error), "muted"); }
  }

  private setStatus(text: string): void {
    this.statusText = text;
    this.render();
  }

  private addMessage(kind: Message["kind"], text: string, presentation: Message["presentation"]): void {
    this.messages.push({ id: crypto.randomUUID(), timestamp: new Date().toISOString(), kind, text, presentation });
    this.persistSessions();
    this.render();
  }

  private scheduleStreamRender(): void {
    if (this.streamRenderTimer) return;
    this.streamRenderTimer = setTimeout(() => {
      this.streamRenderTimer = undefined;
      this.render();
    }, 60);
  }

  private updateStreamingThinking(delta: string): void {
    if (!this.streamingThinkingMessage || this.streamingThinkingMessage.completedAt) {
      this.streamingThinkingMessage = { id: crypto.randomUUID(), timestamp: new Date().toISOString(), kind: "thinking", presentation: "muted", text: delta, expanded: true };
      this.messages.push(this.streamingThinkingMessage);
    } else this.streamingThinkingMessage.text += delta;
    this.scheduleStreamRender();
  }

  private updateStreamingFinal(text: string): void {
    if (this.streamingThinkingMessage) { this.streamingThinkingMessage.expanded = false; this.streamingThinkingMessage = undefined; }
    if (!this.streamingMessage) {
      this.streamingMessage = { id: crypto.randomUUID(), timestamp: new Date().toISOString(), kind: "final", presentation: "normal", text };
      this.messages.push(this.streamingMessage);
    } else {
      this.streamingMessage.text = text;
    }
    this.scheduleStreamRender();
  }

  private render(): void {
    this.persistSessions();
    if (this.chatView) void this.chatView.webview.postMessage({ type: "state", state: this.snapshot() });
    if (this.chat) void this.chat.webview.postMessage({ type: "state", state: this.snapshot() });
    this.renderTerminal();
  }

  private renderTerminal(): void {
    if (this.terminal) void this.terminal.webview.postMessage({ type: "state", runs: this.runs });
  }


}
