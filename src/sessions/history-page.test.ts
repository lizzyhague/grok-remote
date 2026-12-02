import assert from "node:assert/strict";
import test from "node:test";
import { sliceTurnPage, HISTORY_PAGE_BYTE_BUDGET } from "./history.ts";
import type { TurnSnapshot } from "./types.ts";
function turn(id: string, text = "hello"): TurnSnapshot {
  return { id, status: "completed", error: null, items: [{ type: "message", id, role: "assistant", text }] };
}
test("history pages preserve full turns, ordering and remaining boundaries", () => {
  const turns = Array.from({ length: 45 }, (_, i) => turn(String(i)));
  const latest = sliceTurnPage(turns);
  const older = sliceTurnPage(latest.older);
  const first = sliceTurnPage(older.older);
  assert.equal(latest.tasks.length, 20);
  assert.deepEqual([...first.tasks, ...older.tasks, ...latest.tasks], turns);
});
test("history budgets UTF-8 JSON brackets and commas and retains oversized turns", () => {
  const turns = [turn("1", "\u754c"), turn("2", "\u754c")];
  const exact = Buffer.byteLength(JSON.stringify(turns));
  assert.equal(sliceTurnPage(turns, 20, exact).tasks.length, 2);
  assert.equal(sliceTurnPage(turns, 20, exact - 1).tasks.length, 1);
  const oversized = turn("big", "x".repeat(HISTORY_PAGE_BYTE_BUDGET));
  assert.deepEqual(sliceTurnPage([...turns, oversized]).tasks, [oversized]);
});
