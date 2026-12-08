import * as vscode from "vscode";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { spawn, spawnSync, ChildProcessWithoutNullStreams } from "node:child_process";
import * as os from "node:os";
import { compareVersions } from "./version";
import { isToolCallingUnsupported } from "./tool-support";
import { parseTextToolCalls } from "./tool-protocol";

type Config = {
  provider: "openai-compatible";
  baseUrl: string;
  apiKeyEnv?: string;
  model: string;
  temperature?: number;
  maxTokens?: number;
  requestTimeoutMs?: number;
};
type Message = { kind: "thinking" | "final" | "user" | "status"; presentation: "muted" | "normal"; text: string };
type Change = {
  id: string; path: string; operation: "create" | "update" | "delete";
  original: string | null; content: string | null; originalHash: string | null;
  diff: string; status: "pending" | "accepted" | "rejected" | "applied" | "failed";
  toolCallId: string; toolName: string; toolArguments: string;
};
type PendingCommand = {
  id: string; command: string; cwd: string; explanation: string;
  status: "pending" | "running" | "rejected" | "completed" | "failed" | "cancelled";
  toolCallId: string; toolName: string; toolArguments: string;
};
type TerminalRun = { command: string; output: string; exitCode: number | null; status: "running" | "completed" | "failed" | "cancelled" };
type Snapshot = {
  messages: Message[];
  pendingChanges: Array<Pick<Change, "id" | "path" | "operation" | "diff" | "status">>;
  pendingCommands: Array<Pick<PendingCommand, "id" | "command" | "status">>;
  terminal: { visible: boolean; viewId: "permabot.terminal"; runs: TerminalRun[] };
};
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOOL_ROUNDS = 8;
const EXCLUDED = new Set([".git", "node_modules", ".venv", "venv", "dist", "out", ".next"]);

let runtime: Permabot | undefined;

export function activate(context: vscode.ExtensionContext): void {
  runtime = new Permabot(context);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("permabot.chatView", runtime!),
    vscode.commands.registerCommand("permabot.openChat", () => runtime!.openChat()),
    vscode.commands.registerCommand("permabot.openConfiguration", () => runtime!.openConfiguration()),
    vscode.commands.registerCommand("permabot.openMenu", () => runtime!.openMenu()),
    vscode.commands.registerCommand("permabot.openSettings", () => runtime!.openSettings()),
    vscode.commands.registerCommand("permabot.createConfiguration", () => runtime!.createConfiguration()),
    vscode.commands.registerCommand("permabot.stopCommand", () => runtime!.stopCommand()),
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
      vscode.commands.registerCommand("permabot.testing.getSnapshot", () => runtime!.snapshot()),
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
  private messages: Message[] = [];
  private changes: Change[] = [];
  private commands: PendingCommand[] = [];
  private runs: TerminalRun[] = [];
  private conversation: any[] = [];
  private busy = false;
  private textToolMode = false;
  private selfCheckComplete = false;
  private streamingMessage?: Message;
  private requestAbort?: AbortController;
  private activeProcess?: ChildProcessWithoutNullStreams;
  private cancelRequested = false;
  private readonly output = vscode.window.createOutputChannel("Permabot");

  constructor(private readonly context: vscode.ExtensionContext) {}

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
      this.chat.webview.html = this.chatHtml();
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
    view.webview.html = this.chatHtml();
    view.webview.onDidReceiveMessage((message) => this.onChatMessage(message));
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
    const choice = await vscode.window.showQuickPick(
      [
        { label: "$(settings-gear) Settings", value: "settings", description: "Edit .permabot/config.json" },
        { label: "$(cloud-download) Check for Updates", value: "updates", description: "Check GitHub Releases" }
      ],
      { placeHolder: "Permabot" }
    );
    if (choice?.value === "settings") await this.openSettings();
    else if (choice?.value === "updates") await this.checkForUpdates(true);
  }
  async openSettings(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      void vscode.window.showErrorMessage("Open a workspace before configuring Permabot.");
      return;
    }
    const file = path.join(folder.uri.fsPath, ".permabot", "config.json");
    let current: Config = {
      provider: "openai-compatible", baseUrl: "http://localhost:8000/v1",
      apiKeyEnv: "PERMABOT_API_KEY", model: "your-model-id",
      temperature: 0.2, maxTokens: 8192, requestTimeoutMs: 120000
    };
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
      "permabot.settings", "Permabot Settings", vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.webview.html = this.settingsHtml(current);
    panel.webview.onDidReceiveMessage(async (message) => {
      if (message.type === "close") { panel.dispose(); return; }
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
            typeof value.requestTimeoutMs !== "number" || !Number.isInteger(value.requestTimeoutMs) || value.requestTimeoutMs < 1000) {
          throw new Error("Check the provider, HTTP(S) base URL, model, and numeric settings.");
        }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const serialized = JSON.stringify(value, null, 2) + "\n";
        const temp = file + ".tmp";
        fs.writeFileSync(temp, serialized, { flag: "w" });
        fs.renameSync(temp, file);
        this.loadConfiguration();
        await panel.webview.postMessage({ type: "saved" });
        void vscode.window.showInformationMessage("Permabot configuration saved.");
      } catch (error) {
        await panel.webview.postMessage({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  private settingsHtml(config: Config): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    const initial = JSON.stringify(config).replace(/</g, "\\u003c");
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
      body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:24px;max-width:900px;margin:auto}
      h1{font-size:1.5em}p,.hint{color:var(--vscode-descriptionForeground)}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}
      label{display:flex;flex-direction:column;gap:6px;font-weight:600}input,select{box-sizing:border-box;width:100%;padding:8px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border)}
      textarea{box-sizing:border-box;width:100%;min-height:220px;padding:10px;color:var(--vscode-editor-foreground);background:var(--vscode-editor-background);border:1px solid var(--vscode-panel-border);font-family:var(--vscode-editor-font-family)}
      button{margin:14px 8px 0 0;padding:8px 14px;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;cursor:pointer}.error{color:var(--vscode-errorForeground);white-space:pre-wrap}
      </style></head><body><h1>Permabot Settings</h1><p>Edit the connection and generation settings. The JSON preview updates as you change fields.</p>
      <div class="grid">
      <label>Provider<select id="provider"><option value="openai-compatible">OpenAI-compatible</option></select></label>
      <label>Base URL<input id="baseUrl" type="url" placeholder="http://localhost:8000/v1"></label>
      <label>Model<input id="model" placeholder="Model identifier"></label>
      <label>API key environment variable<input id="apiKeyEnv" placeholder="PERMABOT_API_KEY"></label>
      <label>Temperature<input id="temperature" type="number" min="0" max="2" step="0.1"></label>
      <label>Maximum tokens<input id="maxTokens" type="number" min="1" step="1"></label>
      <label>Request timeout (ms)<input id="requestTimeoutMs" type="number" min="1000" step="1000"></label>
      </div><h2>JSON preview</h2><textarea id="json" spellcheck="false" readonly aria-label="Configuration JSON"></textarea>
      <p class="hint">The preview is read-only. Use the fields above to edit the configuration.</p><div id="error" class="error"></div><button id="save">Save configuration</button><button id="cancel" type="button">Close</button>
      <script nonce="${nonce}">const vscode=acquireVsCodeApi();const initial=${initial};const ids=["provider","baseUrl","model","apiKeyEnv","temperature","maxTokens","requestTimeoutMs"];
      for(const id of ids)document.getElementById(id).value=initial[id]??"";
      function value(){return {provider:document.getElementById("provider").value,baseUrl:document.getElementById("baseUrl").value.trim(),model:document.getElementById("model").value.trim(),apiKeyEnv:document.getElementById("apiKeyEnv").value.trim(),temperature:Number(document.getElementById("temperature").value),maxTokens:Number(document.getElementById("maxTokens").value),requestTimeoutMs:Number(document.getElementById("requestTimeoutMs").value)}}
      function preview(){document.getElementById("json").value=JSON.stringify(value(),null,2)}ids.forEach(id=>document.getElementById(id).addEventListener("input",preview));preview();
      document.getElementById("save").onclick=()=>{document.getElementById("error").textContent="";vscode.postMessage({type:"save",config:value()})};
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"close"});
      window.addEventListener("message",e=>{if(e.data.type==="saved"){document.getElementById("error").textContent="Saved."; }if(e.data.type==="error")document.getElementById("error").textContent=e.data.message;});
      </script></body></html>`;
  }

  async createConfiguration(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { void vscode.window.showErrorMessage("Open a workspace before configuring Permabot."); return; }
    const file = path.join(folder.uri.fsPath, ".permabot", "config.json");
    if (fs.existsSync(file)) { void vscode.window.showInformationMessage("Permabot configuration already exists."); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      provider: "openai-compatible", baseUrl: "http://localhost:8000/v1",
      apiKeyEnv: "PERMABOT_API_KEY", model: "your-model-id",
      temperature: 0.2, maxTokens: 8192, requestTimeoutMs: 120000
    }, null, 2) + "\n", { flag: "wx" });
    const document = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(document);
  }

  snapshot(): Snapshot {
    return {
      messages: this.messages.map((item) => ({ ...item })),
      pendingChanges: this.changes.map(({ id, path: file, operation, diff, status }) => ({ id, path: file, operation, diff, status })),
      pendingCommands: this.commands.map(({ id, command, status }) => ({ id, command, status })),
      terminal: { visible: !!this.terminal, viewId: "permabot.terminal", runs: this.runs.map((run) => ({ ...run })) }
    };
  }

  async submitPrompt(prompt: string): Promise<void> {
    if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Prompt must not be empty.");
    if (this.busy) throw new Error("A Permabot request is already running.");
    if (!this.chat && !this.chatView) await this.openChat();
    if (!this.root) throw new Error("Open a workspace before starting a Permabot conversation.");
    if (!this.selfCheckComplete) await this.runSelfCheck();
    if (!this.config) throw new Error("Permabot configuration is not available. Create or fix .permabot/config.json.");
    this.busy = true;
    this.streamingMessage = undefined;
    this.messages.push({ kind: "user", presentation: "normal", text: prompt });
    this.conversation.push({ role: "user", content: prompt });
    this.messages.push({ kind: "status", presentation: "muted", text: "Thinking…" });
    this.render();
    this.requestAbort = new AbortController();
    try {
      await this.agentLoop(this.requestAbort.signal);
    } catch (error) {
      if (!(error instanceof Error && error.name === "AbortError")) {
        this.addMessage("final", error instanceof Error ? error.message : String(error), "normal");
      } else {
        this.addMessage("status", "Generation cancelled.", "muted");
      }
    } finally {
      this.busy = false;
      this.requestAbort = undefined;
      this.render();
    }
  }

  async acceptChange(id: string): Promise<void> {
    const proposal = this.changes.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending file change was not found.");
    const target = this.resolveWorkspacePath(proposal.path, true);
    const exists = fs.existsSync(target);
    if (proposal.operation === "create") {
      if (exists) throw new Error("Cannot create file: it already exists. Ask the agent to regenerate the proposal.");
    } else {
      if (!exists || proposal.originalHash !== this.hash(fs.readFileSync(target, "utf8"))) {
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
    this.render();
    this.appendToolResult(proposal.toolCallId, { success: false, rejected: true });
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async runCommand(id: string): Promise<void> {
    const proposal = this.commands.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending command was not found.");
    const cwd = this.resolveWorkspacePath(proposal.cwd || ".", true);
    proposal.status = "running";
    const run: TerminalRun = { command: proposal.command, output: "", exitCode: null, status: "running" };
    this.runs.push(run);
    this.showTerminal();
    this.render();
    const result = await this.executeCommand(proposal.command, cwd, run);
    proposal.status = result.status;
    this.appendToolResult(proposal.toolCallId, { ...result, output: run.output });
    this.render();
    if (!this.hasPendingActions()) await this.resumeAgent();
  }

  async rejectCommand(id: string): Promise<void> {
    const proposal = this.commands.find((item) => item.id === id && item.status === "pending");
    if (!proposal) throw new Error("Pending command was not found.");
    proposal.status = "rejected";
    this.render();
    this.appendToolResult(proposal.toolCallId, { success: false, rejected: true });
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

  dispose(): void {
    this.requestAbort?.abort();
    this.activeProcess?.kill();
    this.chat?.dispose();
    this.terminal?.dispose();
    this.output.dispose();
  }

  private async runSelfCheck(): Promise<void> {
    if (this.selfCheckComplete) return;
    this.selfCheckComplete = true;
    const report: string[] = [
      "Permabot self-check",
      "OS: " + os.type() + " " + os.release() + " (" + process.platform + "/" + process.arch + ")",
      "Workspace: " + (this.root ?? "not open"),
      "Node.js: " + process.version,
      "Local commands:"
    ];
    const cwd = this.root ?? process.cwd();
    const checks = [
      { name: "ls", command: "ls", args: ["-la"] },
      { name: "rg", command: "rg", args: ["--version"] },
      { name: "git", command: "git", args: ["--version"] },
      { name: "node", command: "node", args: ["--version"] },
      { name: "npm", command: "npm", args: ["--version"] },
      { name: "python", command: "python", args: ["--version"] },
      { name: "python3", command: "python3", args: ["--version"] }
    ];
    for (const check of checks) {
      const result = spawnSync(check.command, check.args, { cwd, encoding: "utf8", timeout: 3000, windowsHide: true });
      const output = String(result.stdout || result.stderr || "").trim().split(/\r?\n/)[0].slice(0, 100);
      report.push("- " + check.name + ": " + (!result.error && result.status === 0 ? "available" + (output ? " (" + output + ")" : "") : "unavailable"));
    }
    const config = this.config;
    if (config) {
      const base = config.baseUrl.replace(/\/+$/, "");
      const apiBase = base.endsWith("/v1") ? base : base + "/v1";
      const modelsUrl = apiBase + "/models";
      const chatUrl = apiBase + "/chat/completions";
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const apiKey = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
      if (apiKey) headers.Authorization = "Bearer " + apiKey;
      report.push("Model server:");
      try {
        const response = await fetch(modelsUrl, { headers, signal: AbortSignal.timeout(8000) });
        if (!response.ok) report.push("- Model listing: HTTP " + response.status);
        else {
          const payload = await response.json() as { data?: Array<{ id?: string }> };
          const models = Array.isArray(payload.data) ? payload.data.map(item => item.id).filter((id): id is string => !!id) : [];
          report.push("- Model listing: available (" + models.length + " model(s))");
          report.push("- Models: " + (models.length ? models.join(", ") : "server returned no model list"));
          report.push("- Configured model " + config.model + ": " + (models.length ? (models.includes(config.model) ? "listed" : "not listed") : "not verifiable"));
        }
      } catch (error) { report.push("- Model listing failed: " + (error instanceof Error ? error.message : String(error))); }
      try {
        const response = await fetch(chatUrl, {
          method: "POST", headers, signal: AbortSignal.timeout(12000),
          body: JSON.stringify({ model: config.model, messages: [{ role: "user", content: "Reply OK. Do not call tools." }],
            tools: [{ type: "function", function: { name: "permabot_probe", description: "Capability probe", parameters: { type: "object", properties: {} } } }],
            tool_choice: "auto", stream: true, max_tokens: 1 })
        });
        if (!response.ok) {
          const detail = (await response.text()).slice(0, 500);
          if (response.status === 400 && isToolCallingUnsupported(detail)) {
            this.textToolMode = true;
            report.push("- API tool calling: unsupported; enabled local text-command fallback");
          } else report.push("- Chat/feature probe: HTTP " + response.status + " (" + detail + ")");
        } else {
          const contentType = response.headers.get("content-type") ?? "";
          report.push("- Chat completions: available");
          report.push("- Streaming: " + (contentType.includes("text/event-stream") ? "SSE available" : (contentType || "unknown response type")));
          report.push("- API tool calling: request accepted");
          await response.body?.cancel().catch(() => undefined);
        }
      } catch (error) { report.push("- Chat/feature probe failed: " + (error instanceof Error ? error.message : String(error))); }
    }
    const summary = report.join("\n");
    this.conversation.push({ role: "system", content: "Environment and server self-check results, verified by Permabot. Use these facts when planning work:\n" + summary });
    this.addMessage("status", summary, "muted");
  }
  private loadConfiguration(): void {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) { this.root = undefined; this.config = undefined; return; }
    this.root = fs.realpathSync(folder.uri.fsPath);
    const configPath = path.join(this.root, ".permabot", "config.json");
    if (!fs.existsSync(configPath)) {
      this.config = undefined;
      this.addMessage("status", "Configuration missing. Create .permabot/config.json with “Permabot: Create Configuration”.", "muted");
      return;
    }
    let parsed: Config;
    try { parsed = JSON.parse(fs.readFileSync(configPath, "utf8")) as Config; }
    catch (error) { throw new Error(`Invalid .permabot/config.json: ${String(error)}`); }
    if (parsed.provider !== "openai-compatible" || typeof parsed.baseUrl !== "string" || !/^https?:\/\//i.test(parsed.baseUrl) || typeof parsed.model !== "string" || !parsed.model.trim()) {
      throw new Error("Invalid Permabot configuration. Set provider to openai-compatible and provide a valid baseUrl and model.");
    }
    this.config = parsed;
  }

  private async agentLoop(signal: AbortSignal): Promise<void> {
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const result = await this.chatCompletion(signal);
      if (result.toolCalls.length) {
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
          const outcome = await this.handleToolCall(call);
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
        this.conversation.push({ role: "assistant", content: result.content });
        if (this.streamingMessage) {
          this.streamingMessage.text = result.content;
          this.streamingMessage = undefined;
          this.render();
        } else {
          this.addMessage("final", result.content, "normal");
        }
      }
      return;
    }
    throw new Error("Agent stopped after reaching the maximum tool-call rounds.");
  }

  private async resumeAgent(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.addMessage("status", "Continuing…", "muted");
    this.requestAbort = new AbortController();
    try { await this.agentLoop(this.requestAbort.signal); }
    catch (error) { this.addMessage("final", error instanceof Error ? error.message : String(error), "normal"); }
    finally { this.busy = false; this.requestAbort = undefined; this.render(); }
  }

  private async chatCompletion(signal: AbortSignal): Promise<{ content: string; toolCalls: ToolCall[] }> {
    if (!this.config) throw new Error("Permabot is not configured. Create .permabot/config.json.");
    const base = this.config.baseUrl.replace(/\/+$/, "");
    const url = base.endsWith("/v1") ? base + "/chat/completions" : base + "/v1/chat/completions";
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
    const apiKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    if (apiKey) headers.Authorization = "Bearer " + apiKey;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs ?? 120000);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "POST", headers, signal: controller.signal,
        body: JSON.stringify({
          model: this.config.model, messages: [{ role: "system", content: this.systemPrompt() }, ...this.conversation],
          ...(this.textToolMode ? {} : { tools: this.toolDefinitions(), tool_choice: "auto" }), stream: true,
          temperature: this.config.temperature ?? 0.2, max_tokens: this.config.maxTokens ?? 8192
        })
      });
    } catch (error) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      if (controller.signal.aborted) throw new DOMException("Request aborted", "AbortError");
      throw new Error(`Could not connect to the configured model server: ${String(error)}`);
    }
    if (!response.ok) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      const errorBody = (await response.text()).slice(0, 2000);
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
    let content = "";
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
          if (typeof thinking === "string" && thinking) this.addMessage("thinking", thinking, "muted");
          if (typeof delta.content === "string" && delta.content) {
            content += delta.content;
            this.updateStreamingFinal(content);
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
      if (signal.aborted || controller.signal.aborted) throw new DOMException("Request aborted", "AbortError");
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
    }
    if (this.textToolMode) {
      const parsed = parseTextToolCalls(content);
      if (parsed.toolCalls.length) {
        content = parsed.content;
        this.updateStreamingFinal(content);
      }
      return { content, toolCalls: parsed.toolCalls };
    }
    return { content, toolCalls: [...calls.values()] };
  }

  private async handleToolCall(call: ToolCall): Promise<any> {
    let args: any;
    try { args = JSON.parse(call.function.arguments || "{}"); }
    catch { return { error: "Tool arguments were not valid JSON." }; }
    try {
      switch (call.function.name) {
        case "list_files": return { files: this.listFiles(String(args.path ?? ".")) };
        case "read_file": return { content: this.readFile(String(args.path ?? "")) };
        case "search_files": return { matches: this.searchFiles(String(args.query ?? "")) };
        case "propose_file_change": {
          const relative = String(args.path ?? "");
          const operation = args.operation;
          if (!["create", "update", "delete"].includes(operation)) throw new Error("Unsupported file operation.");
          const target = this.resolveWorkspacePath(relative, true);
          const exists = fs.existsSync(target);
          if (operation === "create" && exists) throw new Error("Cannot propose create: file already exists.");
          if (operation !== "create" && !exists) throw new Error("Cannot update or delete a file that does not exist.");
          const original = exists ? fs.readFileSync(target, "utf8") : null;
          if (exists && Buffer.byteLength(original!, "utf8") > MAX_FILE_BYTES) throw new Error("File is too large to edit.");
          if (typeof args.content !== "string" && operation !== "delete") throw new Error("File content must be a string.");
          const proposed = operation === "delete" ? null : String(args.content);
          const change: Change = {
            id: crypto.randomUUID(), path: relative.replace(/\\/g, "/"), operation,
            original, content: proposed, originalHash: original === null ? null : this.hash(original),
            diff: this.makeDiff(relative, original, proposed), status: "pending",
            toolCallId: call.id, toolName: call.function.name, toolArguments: call.function.arguments
          };
          this.changes.push(change);
          return "pending";
        }
        case "propose_command": {
          const command = String(args.command ?? "");
          if (!command.trim()) throw new Error("Command must not be empty.");
          const cwd = String(args.cwd ?? ".");
          this.resolveWorkspacePath(cwd, true);
          const pending: PendingCommand = {
            id: crypto.randomUUID(), command, cwd, explanation: String(args.explanation ?? ""),
            status: "pending", toolCallId: call.id, toolName: call.function.name, toolArguments: call.function.arguments
          };
          this.commands.push(pending);
          return "pending";
        }
        default: return { error: `Unknown tool: ${call.function.name}` };
      }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }

  private toolDefinitions(): any[] {
    const string = { type: "string" };
    return [
      { type: "function", function: { name: "list_files", description: "List workspace files under a relative directory.", parameters: { type: "object", properties: { path: string }, additionalProperties: false } } },
      { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file inside the workspace.", parameters: { type: "object", properties: { path: string }, required: ["path"], additionalProperties: false } } },
      { type: "function", function: { name: "search_files", description: "Search workspace file names and text.", parameters: { type: "object", properties: { query: string }, required: ["query"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_file_change", description: "Propose a whole-file create, update, or delete. Never writes until user approval.", parameters: { type: "object", properties: { path: string, operation: { type: "string", enum: ["create", "update", "delete"] }, content: string }, required: ["path", "operation"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_command", description: "Propose a shell command for explicit user approval. Never executes it directly.", parameters: { type: "object", properties: { command: string, cwd: string, explanation: string }, required: ["command"], additionalProperties: false } } }
    ];
  }

  private systemPrompt(): string {
    return [
      "You are Permabot, a coding agent operating only inside the active workspace.",
      this.textToolMode
        ? `Native API tools are unavailable. To call a tool, output exactly <permabot_tool>{"name":"TOOL_NAME","arguments":{...}}</permabot_tool>. Valid names: list_files ({path}), read_file ({path}), search_files ({query}), propose_file_change ({path,operation,content}), propose_command ({command,cwd,explanation}). Use valid JSON and no markdown fences. When no tool is needed, answer normally. Never invent tool results.`
        : "Use list_files, read_file, and search_files to inspect the workspace when useful. For every file write, call propose_file_change and wait for user approval; never claim it is written before approval. For every shell command, call propose_command and wait for user approval; never execute commands yourself.",
      "After a user approves a proposal, continue the task using the returned tool result. Be concise and report verified outcomes.",
      "Do not access paths outside the workspace."
    ].join("\n");
  }

  private listFiles(relative: string): string[] {
    const base = this.resolveWorkspacePath(relative, true);
    const result: string[] = [];
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (EXCLUDED.has(entry.name)) continue;
        const absolute = path.join(dir, entry.name);
        const relativePath = path.relative(this.root!, absolute).split(path.sep).join("/");
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink() || this.isGitIgnored(relativePath, stat.isDirectory())) continue;
        if (stat.isDirectory()) visit(absolute);
        else if (stat.isFile()) result.push(relativePath);
        if (result.length >= 2000) return;
      }
    };
    visit(base);
    return result;
  }


  private isGitIgnored(relativePath: string, isDirectory: boolean): boolean {
    const ignoreFile = path.join(this.root!, ".gitignore");
    if (!fs.existsSync(ignoreFile)) return false;
    const patterns = fs.readFileSync(ignoreFile, "utf8").split(/\r?\n/);
    let ignored = false;
    for (let pattern of patterns) {
      pattern = pattern.trim();
      if (!pattern || pattern.startsWith("#")) continue;
      const negate = pattern.startsWith("!");
      if (negate) pattern = pattern.slice(1);
      pattern = pattern.replace(/^\//, "").replace(/\/$/, "");
      const escaped = pattern.replace(/[.*+?^$()|[\]{}]/g, (character) => "\\" + character)
        .replace(/\*\*/g, "§§DOUBLESTAR§§").replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]").replace(/§§DOUBLESTAR§§/g, ".*");
      const expression = pattern.includes("/") ? new RegExp("^" + escaped + (isDirectory ? "(?:/.*)?$" : "$")) :
        new RegExp("(?:^|/)" + escaped + (isDirectory ? "(?:/.*)?$" : "$"));
      if (expression.test(relativePath)) ignored = !negate;
    }
    return ignored;
  }

  private readFile(relative: string): string {
    const file = this.resolveWorkspacePath(relative, false);
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("File is not a supported text file or exceeds 512 KiB.");
    const data = fs.readFileSync(file);
    if (data.includes(0)) throw new Error("Binary files cannot be read as text.");
    return data.toString("utf8");
  }

  private searchFiles(query: string): Array<{ path: string; line: number; text: string }> {
    if (!query) throw new Error("Search query must not be empty.");
    const matches: Array<{ path: string; line: number; text: string }> = [];
    for (const file of this.listFiles(".")) {
      try {
        const text = this.readFile(file);
        text.split(/\r?\n/).forEach((line, index) => {
          if (line.toLowerCase().includes(query.toLowerCase()) && matches.length < 200) matches.push({ path: file, line: index + 1, text: line.slice(0, 500) });
        });
      } catch { /* Skip binary, oversized, or unreadable files. */ }
      if (matches.length >= 200) break;
    }
    return matches;
  }

  private resolveWorkspacePath(relative: string, allowMissing: boolean): string {
    if (!this.root) throw new Error("No workspace is open.");
    if (!relative || path.isAbsolute(relative) || path.win32.isAbsolute(relative)) throw new Error("Workspace paths must be relative.");
    const candidate = path.resolve(this.root, relative);
    if (candidate !== this.root && !candidate.startsWith(this.root + path.sep)) throw new Error("Path escapes the active workspace.");
    let probe = candidate;
    while (!fs.existsSync(probe)) {
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    const realProbe = fs.realpathSync(probe);
    if (realProbe !== this.root && !realProbe.startsWith(this.root + path.sep)) throw new Error("Symbolic link resolves outside the workspace.");
    if (!allowMissing && !fs.existsSync(candidate)) throw new Error("File does not exist.");
    if (fs.existsSync(candidate)) {
      const real = fs.realpathSync(candidate);
      if (real !== this.root && !real.startsWith(this.root + path.sep)) throw new Error("Symbolic link resolves outside the workspace.");
      return real;
    }
    return candidate;
  }

  private makeDiff(file: string, before: string | null, after: string | null): string {
    const oldLines = (before ?? "").replace(/\r\n/g, "\n").split("\n");
    const newLines = (after ?? "").replace(/\r\n/g, "\n").split("\n");
    const lines = [`--- ${before === null ? "/dev/null" : "a/" + file}`, `+++ ${after === null ? "/dev/null" : "b/" + file}`, "@@ -1," + (before === null ? 0 : oldLines.length) + " +1," + (after === null ? 0 : newLines.length) + " @@"];
    for (const line of oldLines) if (before !== null) lines.push("-" + line);
    for (const line of newLines) if (after !== null) lines.push("+" + line);
    return lines.join("\n");
  }

  private hash(value: string): string { return crypto.createHash("sha256").update(value, "utf8").digest("hex"); }

  private async executeCommand(command: string, cwd: string, run: TerminalRun): Promise<{ status: "completed" | "failed" | "cancelled"; exitCode: number | null }> {
    return await new Promise((resolve) => {
      let settled = false;
      const finish = (status: "completed" | "failed" | "cancelled", code: number | null) => {
        if (settled) return;
        settled = true;
        run.status = status;
        run.exitCode = code;
        this.activeProcess = undefined;
        this.render();
        resolve({ status, exitCode: code });
      };
      try {
        const child = spawn(command, { cwd, shell: true, windowsHide: true });
        this.activeProcess = child;
        this.cancelRequested = false;
        child.stdout.on("data", (chunk: Buffer) => { run.output += chunk.toString(); this.renderTerminal(); });
        child.stderr.on("data", (chunk: Buffer) => { run.output += chunk.toString(); this.renderTerminal(); });
        child.on("error", (error) => { run.output += error.message; finish("failed", null); });
        child.on("close", (code, signal) => {
          if (this.cancelRequested) finish("cancelled", code);
          else if (signal) finish("failed", code);
          else finish(code === 0 ? "completed" : "failed", code);
        });
      } catch (error) { run.output += String(error); finish("failed", null); }
    });
  }

  private showTerminal(): void {
    if (!this.terminal) {
      this.terminal = vscode.window.createWebviewPanel("permabot.terminal", "Permabot Terminal", vscode.ViewColumn.Beside, { enableScripts: true, retainContextWhenHidden: true });
      this.terminal.webview.html = this.terminalHtml();
      this.terminal.webview.onDidReceiveMessage((message) => {
        if (message.type === "stop") this.stopCommand();
      });
      this.terminal.onDidDispose(() => { this.terminal = undefined; });
    } else this.terminal.reveal(vscode.ViewColumn.Beside);
    this.renderTerminal();
  }

  private async onChatMessage(message: any): Promise<void> {
    try {
      if (message.type === "submit") await this.submitPrompt(String(message.prompt ?? ""));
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

  private addMessage(kind: Message["kind"], text: string, presentation: Message["presentation"]): void {
    this.messages.push({ kind, text, presentation });
    this.render();
  }

  private updateStreamingFinal(text: string): void {
    if (!this.streamingMessage) {
      this.streamingMessage = { kind: "final", presentation: "normal", text };
      this.messages.push(this.streamingMessage);
    } else {
      this.streamingMessage.text = text;
    }
    this.render();
  }

  private render(): void {
    if (this.chatView) void this.chatView.webview.postMessage({ type: "state", state: this.snapshot() });
    if (this.chat) void this.chat.webview.postMessage({ type: "state", state: this.snapshot() });
    this.renderTerminal();
  }

  private renderTerminal(): void {
    if (this.terminal) void this.terminal.webview.postMessage({ type: "state", runs: this.runs });
  }

  private chatHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return String.raw`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><meta name="viewport" content="width=device-width, initial-scale=1"><style nonce="${nonce}">
      body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:10px}#messages{display:flex;flex-direction:column;gap:10px}.message{white-space:pre-wrap;overflow-wrap:anywhere}.thinking,.status{color:var(--vscode-descriptionForeground);font-size:.92em}.user{font-weight:600}.pending{border:1px solid var(--vscode-panel-border);padding:10px;margin:12px 0;border-radius:4px}.diff,pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:8px;max-height:300px;overflow:auto}.actions{display:flex;gap:8px;margin-top:8px}button{color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;padding:5px 10px;cursor:pointer}button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}textarea{box-sizing:border-box;width:100%;min-height:70px;margin-top:12px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border);padding:8px}#send{margin-top:6px}</style></head><body>
      <div id="messages"></div><div id="pending"></div><textarea id="prompt" placeholder="Ask Permabot to work in this workspace…"></textarea><div class="actions"><button id="send">Send</button><button class="secondary" id="cancel">Cancel</button></div>
      <script nonce="${nonce}">
      const vscode=acquireVsCodeApi();let state={};
      const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
      const md=s=>esc(s).replace(/\x60\x60\x60([\w-]*)\n([\s\S]*?)\x60\x60\x60/g,'<pre><code>$2</code></pre>').replace(/^### (.+)$/gm,'<h3>$1</h3>').replace(/^## (.+)$/gm,'<h2>$1</h2>').replace(/^# (.+)$/gm,'<h1>$1</h1>').replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/\x60([^\x60]+)\x60/g,'<code>$1</code>').replace(/\n/g,'<br>');
      function render(s){state=s;document.getElementById("messages").innerHTML=(s.messages||[]).map(m=>'<div class="message '+esc(m.kind)+'">'+(m.kind==="final"?md(m.text):esc(m.text))+'</div>').join("");
      const pendingChanges=(s.pendingChanges||[]).filter(x=>x.status==="pending");
      document.getElementById("pending").innerHTML=(pendingChanges.length?'<div class="actions"><button data-action="acceptAll">Accept all changes</button><button class="secondary" data-action="rejectAll">Reject all changes</button></div>': '')+[...pendingChanges.map(x=>'<section class="pending"><b>'+esc(x.operation)+' '+esc(x.path)+'</b><pre class="diff">'+esc(x.diff)+'</pre><div class="actions"><button data-action="accept" data-id="'+esc(x.id)+'">Accept</button><button class="secondary" data-action="reject" data-id="'+esc(x.id)+'">Reject</button></div></section>'),...(s.pendingCommands||[]).filter(x=>x.status==="pending").map(x=>'<section class="pending"><b>Pending command</b><pre>'+esc(x.command)+'</pre><div>'+esc(x.explanation||"")+'</div><div class="actions"><button data-action="run" data-id="'+esc(x.id)+'">Run</button><button class="secondary" data-action="rejectCommand" data-id="'+esc(x.id)+'">Reject</button></div></section>')].join("");}
      document.getElementById("send").onclick=()=>{const p=document.getElementById("prompt");if(p.value.trim()){vscode.postMessage({type:"submit",prompt:p.value});p.value="";}};
      document.getElementById("prompt").addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();document.getElementById("send").click();}});
      document.getElementById("cancel").onclick=()=>vscode.postMessage({type:"cancel"});
      document.getElementById("pending").onclick=e=>{const b=e.target.closest("button[data-action]");if(b)vscode.postMessage({type:b.dataset.action,id:b.dataset.id});};
      window.addEventListener("message",e=>{if(e.data.type==="state")render(e.data.state);});
      </script></body></html>`;
  }

  private terminalHtml(): string {
    const nonce = crypto.randomBytes(16).toString("hex");
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';"><style nonce="${nonce}">body{font-family:var(--vscode-editor-font-family);color:var(--vscode-foreground);padding:12px}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--vscode-textCodeBlock-background);padding:10px}.status{color:var(--vscode-descriptionForeground)}</style></head><body><h3>Permabot Terminal</h3><button id="stop">Stop current command</button><div id="runs"></div><script nonce="${nonce}">const vscode=acquireVsCodeApi();document.getElementById("stop").onclick=()=>vscode.postMessage({type:"stop"});const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));window.addEventListener("message",e=>{if(e.data.type==="state")document.getElementById("runs").innerHTML=e.data.runs.map(r=>'<h4>'+esc(r.command)+' — '+esc(r.status)+' (exit '+esc(r.exitCode)+')</h4><pre>'+esc(r.output)+'</pre>').join("");});</script></body></html>`;
  }
}
