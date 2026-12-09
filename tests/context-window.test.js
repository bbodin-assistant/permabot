const assert = require("node:assert/strict");
const test = require("node:test");
const { resolveContextWindow } = require("../out/config/config");

test("max resolves to the model-reported context maximum", () => {
  assert.equal(resolveContextWindow("max", 131072), 131072);
  assert.equal(resolveContextWindow(undefined, 32768), 32768);
});

test("fixed context budgets are accepted when within the model maximum", () => {
  assert.equal(resolveContextWindow(16384, 32768), 16384);
  assert.equal(resolveContextWindow(32768, 32768), 32768);
});

test("fixed context budgets above the model maximum are rejected", () => {
  assert.throws(() => resolveContextWindow(65536, 32768), /65,536 tokens.*32,768 tokens/);
});

test("invalid or unverifiable context budgets are rejected", () => {
  assert.throws(() => resolveContextWindow(0, 32768), /positive whole number/);
  assert.throws(() => resolveContextWindow(1024, undefined), /did not report/);
  assert.throws(() => resolveContextWindow("max", undefined), /did not report/);
});
