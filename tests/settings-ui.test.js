const assert = require("node:assert/strict");
const test = require("node:test");
const { createSettingsHtml } = require("../out/webview/html");

test("settings preserve configured values and show server model metadata", () => {
  const html = createSettingsHtml({
    provider: "openai-compatible", baseUrl: "https://models.example.test/v1", model: "coder-large",
    apiKeyEnv: "PERMABOT_API_KEY", temperature: 0.2, maxTokens: 16384, requestTimeoutMs: 120000, reasoningEffort: "high"
  });
  assert.ok(html.includes('"baseUrl":"https://models.example.test/v1"'));
  assert.ok(html.includes('"model":"coder-large"'));
  assert.match(html, /type:"refreshModels",requestId,config:value\(\)/);
  assert.match(html, /addEventListener\("change",refreshModels\)/);
  assert.match(html, /d\.capabilities/);
  assert.match(html, /d\.supportedParameters/);
  assert.match(html, /Maximum context window:/);
  assert.doesNotMatch(html, /contextWindow|Context window \(tokens\)/);
});
