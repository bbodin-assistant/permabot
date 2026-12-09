const assert = require("node:assert/strict");
const test = require("node:test");
const { createSettingsHtml } = require("../out/webview/html");

test("settings page script is valid and initial config is shown immediately", () => {
  const config = {
    provider: "openai-compatible", baseUrl: "https://models.example.test/v1", model: "coder-large",
    apiKeyEnv: "PERMABOT_API_KEY", temperature: 0.2, maxTokens: 16384, requestTimeoutMs: 120000, reasoningEffort: "high"
  };
  const html = createSettingsHtml(config);
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script, "settings script exists");
  assert.doesNotThrow(() => new Function(script), "generated settings script must parse");
  assert.match(script, /const initial=\{"provider":"openai-compatible","baseUrl":"https:\/\/models\.example\.test\/v1","model":"coder-large"/);
  assert.match(script, /if\(initial\.model\)modelEl\.innerHTML/);
  assert.match(script, /function preview\(\)/);
  assert.match(script, /document\.getElementById\("refresh"\)\.onclick=refreshModels/);
  assert.match(script, /type:"refreshModels"/);
  assert.match(script, /d\.capabilities/);
  assert.match(script, /d\.supportedParameters/);
  assert.match(script, /Maximum context window:/);
  assert.doesNotMatch(html, /contextWindow|Context window \(tokens\)/);
});

test("model discovery failure retains the configured model and refresh remains retryable", () => {
  const html = createSettingsHtml({
    provider: "openai-compatible", baseUrl: "http://localhost:8000/v1", model: "configured-model",
    apiKeyEnv: "PERMABOT_API_KEY", temperature: 0.2, maxTokens: 8192, requestTimeoutMs: 120000, reasoningEffort: "high"
  });
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /models=selected\?\[selected\]:\[\]/);
  assert.match(script, /configured model retained/);
});
