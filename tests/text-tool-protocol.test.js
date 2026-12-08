const test = require("node:test");
const assert = require("node:assert/strict");
const { parseTextToolCalls } = require("../out/tool-protocol.js");

test("parses a text-protocol workspace tool call", () => {
  const parsed = parseTextToolCalls('Inspect files <permabot_tool>{"name":"list_files","arguments":{"path":"."}}</permabot_tool>');
  assert.equal(parsed.content, "Inspect files");
  assert.equal(parsed.toolCalls.length, 1);
  assert.equal(parsed.toolCalls[0].function.name, "list_files");
  assert.deepEqual(JSON.parse(parsed.toolCalls[0].function.arguments), { path: "." });
});

test("parses multiple calls and removes protocol markers", () => {
  const parsed = parseTextToolCalls('<permabot_tool>{"name":"read_file","arguments":{"path":"a.txt"}}</permabot_tool>\n<permabot_tool>{"name":"search_files","arguments":{"query":"needle"}}</permabot_tool>');
  assert.equal(parsed.toolCalls.length, 2);
  assert.equal(parsed.content, "");
});

test("ignores malformed and non-object tool arguments", () => {
  const parsed = parseTextToolCalls('<permabot_tool>bad json</permabot_tool><permabot_tool>{"name":"read_file","arguments":[]}</permabot_tool>');
  assert.equal(parsed.toolCalls.length, 0);
});
