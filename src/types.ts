export type Message = { kind: "thinking" | "final" | "user" | "status" | "request"; presentation: "muted" | "normal"; text: string; id?: string; timestamp?: string; completedAt?: string; expanded?: boolean; commandHandled?: boolean };
export type Change = {
  id: string; path: string; operation: "create" | "update" | "delete";
  original: string | null; content: string | null; originalHash: string | null;
  diff: string; status: "pending" | "accepted" | "rejected" | "applied" | "failed" | "cancelled";
  toolCallId: string; toolName: string; toolArguments: string;
};
export type PendingCommand = {
  id: string; command: string; cwd: string; explanation: string;
  status: "pending" | "starting" | "running" | "rejected" | "completed" | "failed" | "cancelled";
  toolCallId: string; toolName: string; toolArguments: string;
};
export type TerminalRun = { command: string; output: string; stdout?: string; stderr?: string; cwd?: string; startedAt?: string; completedAt?: string; exitCode: number | null; status: "starting" | "running" | "completed" | "failed" | "cancelled" };
export type SessionSummary = { id: string; title: string; createdAt: string; updatedAt: string };
export type AuditEvent = { id: string; timestamp: string; category: string; action: string; details: string; status: string };
export type Snapshot = {
  sessions: SessionSummary[]; activeSessionId: string; audit: AuditEvent[];
  messages: Message[];
  statusText: string;
  pendingChanges: Array<Pick<Change, "id" | "path" | "operation" | "diff" | "status">>;
  pendingCommands: Array<Pick<PendingCommand, "id" | "command" | "status">>;
  terminal: { visible: boolean; viewId: "permabot.terminal"; runs: TerminalRun[] };
};
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

