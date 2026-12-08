const test = require("node:test");
const assert = require("node:assert/strict");
const { compareVersions } = require("../out/version.js");

test("detects a patch update", () => {
  assert.equal(compareVersions("0.1.3", "0.1.2"), 1);
});

test("compares all numeric segments", () => {
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("1.2.0", "1.10.0"), -1);
});

test("treats omitted trailing zeroes and v prefix as equivalent", () => {
  assert.equal(compareVersions("0.1", "0.1.0"), 0);
  assert.equal(compareVersions("v0.1.3", "0.1.3"), 0);
});

test("detects older and identical versions", () => {
  assert.equal(compareVersions("0.1.1", "0.1.2"), -1);
  assert.equal(compareVersions("0.1.2", "0.1.2"), 0);
});
