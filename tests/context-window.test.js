const assert = require("node:assert/strict");
const test = require("node:test");
const { createDefaultConfig } = require("../out/config/config");

test("context-window size is not a configurable default", () => {
  assert.equal(Object.hasOwn(createDefaultConfig(), "contextWindow"), false);
});
