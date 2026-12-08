export function getToolDefinitions(): any[] {
    const string = { type: "string" };
    return [
      { type: "function", function: { name: "list_files", description: "List workspace files under a relative directory.", parameters: { type: "object", properties: { path: string }, additionalProperties: false } } },
      { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file inside the workspace.", parameters: { type: "object", properties: { path: string }, required: ["path"], additionalProperties: false } } },
      { type: "function", function: { name: "search_files", description: "Search workspace file names and text.", parameters: { type: "object", properties: { query: string }, required: ["query"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_file_change", description: "Propose a whole-file create, update, or delete. Never writes until user approval.", parameters: { type: "object", properties: { path: string, operation: { type: "string", enum: ["create", "update", "delete"] }, content: string }, required: ["path", "operation"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_command", description: "Propose a shell command for explicit user approval. Never executes it directly.", parameters: { type: "object", properties: { command: string, cwd: string, explanation: string }, required: ["command"], additionalProperties: false } } }
    ];
}

export function buildSystemPrompt(textToolMode: boolean): string {
    return [
      "You are Permabot, a coding agent operating only inside the active workspace.",
      textToolMode
        ? `Native API tools are unavailable. To call a tool, output exactly <permabot_tool>{"name":"TOOL_NAME","arguments":{...}}</permabot_tool>. Valid names: list_files ({path}), read_file ({path}), search_files ({query}), propose_file_change ({path,operation,content}), propose_command ({command,cwd,explanation}). Use valid JSON and no markdown fences. When no tool is needed, answer normally. Never invent tool results.`
        : "Use list_files, read_file, and search_files to inspect the workspace when useful. For every file write, call propose_file_change and wait for user approval; never claim it is written before approval. For every shell command, call propose_command and wait for user approval; never execute commands yourself.",
      "After a user approves a proposal, continue the task using the returned tool result. Be concise and report verified outcomes.",
      "Do not access paths outside the workspace."
    ].join("\\n");
}
