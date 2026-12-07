const assert = require("node:assert/strict");
const { test } = require("node:test");
const { FailureStreak } = require("#/host/lease-policy");

test("a health failure only counts when it repeats without a success in between", () => {
  const streak = new FailureStreak(3);
  assert.deepEqual([streak.fail(), streak.fail()], [false, false]);
  streak.ok();
  assert.deepEqual([streak.fail(), streak.fail(), streak.fail(), streak.fail()], [false, false, true, true]);
});
