import type { Config } from "./config/config";

export export type Message = { kind: "thinking" | "final" | "user" | "status"; presentation: "muted" | "normal"; text: string };
export type Change = {
  id: string; path: string; operation: "create" | "update" | "delete";
  original: string | null; content: string | null; originalHash: string | null;
  diff: string; status: "pending" | "accepted" | "rejected" | "applied" | "failed";
  toolCallId: string; toolName: string; toolArguments: string;
};
export type PendingCommand = {
  id: string; command: string; cwd: string; explanation: string;
  status: "pending" | "running" | "rejected" | "completed" | "failed" | "cancelled";
  toolCallId: string; toolName: string; toolArguments: string;
};
export type TerminalRun = { command: string; output: string; exitCode: number | null; status: "running" | "completed" | "failed" | "cancelled" };
export type Snapshot = {
  messages: Message[];
  pendingChanges: Array<Pick<Change, "id" | "path" | "operation" | "diff" | "status">>;
  pendingCommands: Array<Pick<PendingCommand, "id" | "command" | "status">>;
  terminal: { visible: boolean; viewId: "permabot.terminal"; runs: TerminalRun[] };
};
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

