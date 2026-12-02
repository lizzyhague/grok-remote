import assert from "node:assert/strict";
import test from "node:test";
import { readWsCompression } from "./main.ts";
test("compression defaults on and validates boolean settings", () => {
  assert.equal(readWsCompression(undefined), true);
  for (const value of ["1", "true", "on", " TRUE "]) assert.equal(readWsCompression(value), true);
  for (const value of ["0", "false", "off", " OFF "]) assert.equal(readWsCompression(value), false);
  for (const value of ["", "yes", "2"]) assert.throws(() => readWsCompression(value), /GROK_REMOTE_WS_COMPRESSION/u);
});
