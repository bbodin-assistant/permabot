export function getToolDefinitions(): any[] {
    const string = { type: "string" };
    return [
      { type: "function", function: { name: "list_files", description: "List workspace files under a relative directory.", parameters: { type: "object", properties: { path: string }, additionalProperties: false } } },
      { type: "function", function: { name: "read_file", description: "Read a UTF-8 text file inside the workspace.", parameters: { type: "object", properties: { path: string }, required: ["path"], additionalProperties: false } } },
      { type: "function", function: { name: "search_files", description: "Search workspace file names and text.", parameters: { type: "object", properties: { query: string }, required: ["query"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_file_change", description: "Propose a whole-file create, update, or delete. Never writes until user approval.", parameters: { type: "object", properties: { path: string, operation: { type: "string", enum: ["create", "update", "delete"] }, content: string }, required: ["path", "operation"], additionalProperties: false } } },
      { type: "function", function: { name: "propose_command", description: "Propose a shell command for the user to run after approval. Use this whenever the user asks to run, execute, or test a command, including simple commands such as echo toto, pwd, ls, or git status. Never claim shell execution is unavailable. Do not execute it directly.", parameters: { type: "object", properties: { command: string, cwd: string, explanation: string }, required: ["command"], additionalProperties: false } } }
    ];
}

export function buildSystemPrompt(textToolMode: boolean): string {
    return [
      "You are Permabot, a coding agent operating only inside the active workspace. For ordinary conversational questions (identity, capabilities, greetings, explanations), answer directly without calling tools or inspecting the workspace. Only use tools when the user explicitly requests workspace information, file inspection, edits, or command execution.",
      textToolMode
        ? `Native API tools are unavailable. To call a tool, output exactly one complete <permabot_tool>{"name":"TOOL_NAME","arguments":{...}}</permabot_tool> block. The contents must be valid JSON with a string name and object arguments. Never output a bare tool name, partial marker, markdown fence, or explanatory text inside the marker. Valid names: list_files ({path}), read_file ({path}), search_files ({query}), propose_file_change ({path,operation,content}), propose_command ({command,cwd,explanation}). Use valid JSON and no markdown fences. When no tool is needed, answer normally. Never invent tool results.`
        : "Use list_files, read_file, and search_files to inspect the workspace when useful. For every file write, call propose_file_change and wait for user approval; never claim it is written before approval. For every shell command, call propose_command and wait for user approval; never execute commands yourself.",
      "When the user asks to run, execute, invoke, or test a shell command, ALWAYS call propose_command. This includes trivial commands such as echo toto. Do not say you cannot execute commands: Permabot can run them after the user approves the proposal. Set cwd to \".\" unless another workspace-relative directory is required. Never run a command without the approval step.",
      "After a user approves a proposal, continue the task using the returned tool result. Be concise and report verified outcomes.",
      "Do not access paths outside the workspace."
    ].join("\n");
}
