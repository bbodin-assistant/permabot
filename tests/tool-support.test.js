import test from "node:test";
import assert from "node:assert/strict";
import { isToolCallingUnsupported } from "../out/tool-support";

test("detects Ollama registry tool support errors", () => {
  assert.equal(isToolCallingUnsupported("registry.ollama.ai does not support tools"), true);
});
test("detects common OpenAI-compatible tool errors", () => {
  assert.equal(isToolCallingUnsupported("Tool calling is not supported by this model"), true);
  assert.equal(isToolCallingUnsupported("tools are unsupported"), true);
});
test("does not classify unrelated HTTP errors as missing tool support", () => {
  assert.equal(isToolCallingUnsupported("invalid API key"), false);
  assert.equal(isToolCallingUnsupported("model not found"), false);
});
