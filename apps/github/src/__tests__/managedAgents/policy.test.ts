import { test } from "node:test";
import assert from "node:assert/strict";
import { policyFromEnv } from "../../managedAgents/index.js";

const ON = {
  ROUTER_INTAKE_ENABLED: "1",
  ROUTER_ACTIVATION_TIME: "2026-12-01T00:00:00Z",
  ROUTER_OPERATOR_ISSUE: "smolpaws/smolpaws#1",
};

test("valid configuration turns intake on with the configured limits", () => {
  const p = policyFromEnv({ ...ON, ROUTER_DAILY_LIMIT: "5", ROUTER_MAX_CONCURRENT: "1" });
  assert.equal(p.intakeEnabled, true);
  assert.equal(p.dailyLimit, 5);
  assert.equal(p.maxConcurrent, 1);
});

test("unset limits use the defaults", () => {
  const p = policyFromEnv(ON);
  assert.equal(p.intakeEnabled, true);
  assert.equal(p.dailyLimit, 20);
  assert.equal(p.maxConcurrent, 2);
  assert.equal(p.watchdogMs, 20 * 60_000);
});

for (const bad of ["abc", "0", "-3", "1.5", "Infinity", "1e400"]) {
  test(`malformed ROUTER_DAILY_LIMIT=${bad} keeps intake off and admits nothing`, () => {
    const p = policyFromEnv({ ...ON, ROUTER_DAILY_LIMIT: bad });
    assert.equal(p.intakeEnabled, false);
    assert.equal(p.dailyLimit, 0);
  });
}

test("malformed concurrency or watchdog also keeps intake off", () => {
  assert.equal(policyFromEnv({ ...ON, ROUTER_MAX_CONCURRENT: "two" }).intakeEnabled, false);
  assert.equal(policyFromEnv({ ...ON, ROUTER_WATCHDOG_MINUTES: "-1" }).intakeEnabled, false);
});
