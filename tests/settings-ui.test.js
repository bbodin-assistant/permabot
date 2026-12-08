const assert = require("node:assert/strict");
const test = require("node:test");
const { createSettingsHtml } = require("../out/webview/html");

test("settings reflect the configured Base URL and refresh models from the current form value", () => {
  const html = createSettingsHtml({
    provider: "openai-compatible",
    baseUrl: "https://models.example.test/v1",
    model: "coder-large",
    apiKeyEnv: "PERMABOT_API_KEY",
    temperature: 0.2,
    maxTokens: 16384,
    requestTimeoutMs: 120000,
    reasoningEffort: "high"
  });

  assert.match(html, /id="baseUrl"[^>]*value=/); // populated by the initial config script
  assert.match(html, /id="refresh"[^>]*title="Reload models from this Base URL"/);
  assert.match(html, /document\.getElementById\("refresh"\)\.onclick=refreshModels/);
  assert.match(html, /baseUrl=value\(\)\.baseUrl/);
  assert.match(html, /type:"refreshModels",requestId,config:value\(\)/);
  assert.match(html, /d\.requestId===modelRequestId/);
  assert.match(html, /d\.requestId===detailRequestId/);
  assert.match(html, /Context window:/);
});
