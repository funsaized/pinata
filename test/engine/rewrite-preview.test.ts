import assert from "node:assert/strict";
import test from "node:test";
import { safePreview, safePreviewBlock } from "../../engine/sources/preview.ts";

test("one-line previews preserve graphemes and remove controls before hiding credentials", () => {
  const content = "🍬 中文 e\u0301";
  assert.equal(
    safePreview("\x1b[31m" + content + "\x1b[0m\n\x1b]52;c;payload\x07\u202e done"),
    content + " done",
  );
  for (const secret of [
    "Bearer hidden",
    'password="hidden value"',
    '"api_key": "hidden"',
    "APP_HOME=/hidden",
    "https://someone:hidden@example.org",
    "ghp_hidden0123",
    "--access-token hidden",
    "Authorization: Basic hidden",
    "keyToken=hidden",
  ])
    assert.doesNotMatch(safePreview("Result " + secret), /hidden/);
  assert.equal(safePreview("42 tokens used"), "42 tokens used");
});

test("block previews preserve indentation and stop before multiline credentials", () => {
  const code = "\tlet count = 1\n  count++\n";
  assert.equal(
    safePreviewBlock(code + "\x1b[31mAPI_KEY=first\x1b[0m\nsecond"),
    code + "[redacted]",
  );
  assert.equal(safePreviewBlock("A===B\n" + code), "A===B\n" + code);
});
