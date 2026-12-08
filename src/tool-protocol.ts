export type ParsedTextToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export function parseTextToolCalls(text: string): { content: string; toolCalls: ParsedTextToolCall[] } {
  const toolCalls: ParsedTextToolCall[] = [];
  const pattern = /<permabot_tool>\s*([\s\S]*?)\s*<\/permabot_tool>/g;
  let match: RegExpExecArray | null;
  let index = 0;
  while ((match = pattern.exec(text)) !== null) {
    try {
      const value = JSON.parse(match[1]);
      if (!value || typeof value.name !== "string" || !value.name ||
          !value.arguments || typeof value.arguments !== "object" || Array.isArray(value.arguments)) continue;
      toolCalls.push({ id: "text-call-" + Date.now() + "-" + index++, type: "function",
        function: { name: value.name, arguments: JSON.stringify(value.arguments) } });
    } catch { /* Ignore malformed markers. */ }
  }
  return { content: text.replace(pattern, "").trim(), toolCalls };
}

