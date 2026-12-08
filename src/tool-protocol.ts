export type ParsedTextToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export function parseTextToolCalls(text: string): { content: string; toolCalls: ParsedTextToolCall[]; protocolError?: string } {
  const toolCalls: ParsedTextToolCall[] = [];
  const pattern = /<permabot_tool>\s*([\s\S]*?)\s*<\/permabot_tool>/g;
  let match: RegExpExecArray | null;
  let index = 0;
  let malformed = false;
  while ((match = pattern.exec(text)) !== null) {
    try {
      const value = JSON.parse(match[1]);
      if (!value || typeof value.name !== "string" || !value.name || !value.arguments || typeof value.arguments !== "object" || Array.isArray(value.arguments)) { malformed = true; continue; }
      toolCalls.push({ id: "text-call-" + Date.now() + "-" + index++, type: "function", function: { name: value.name, arguments: JSON.stringify(value.arguments) } });
    } catch { malformed = true; }
  }
  const openingCount = (text.match(/<permabot_tool>/g) ?? []).length;
  const closingCount = (text.match(/<\/permabot_tool>/g) ?? []).length;
  if (openingCount !== closingCount) malformed = true;
  if (malformed) return { content: text.replace(/<\/?permabot_tool>/g, "").trim(), toolCalls: [], protocolError: "The model emitted an incomplete or invalid <permabot_tool> payload. No tool was executed." };
  return { content: text.replace(pattern, "").trim(), toolCalls };
}
