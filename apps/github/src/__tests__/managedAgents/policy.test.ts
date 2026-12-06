import { test } from "node:test";
import assert from "node:assert/strict";
import { policyFromEnv, routerOwnsMention } from "../../managedAgents/index.js";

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

// ---------------------------------------------------------------- routerOwnsMention

const BOUND = { DB: {} as D1Database, RUN_LOGS: {} as R2Bucket, GITHUB_USER_TOKEN: "t" };
const ACTIVE = { ...BOUND, ...ON, ROUTER_ALLOWED_REPO_IDS: "42" };
const COMMAND = { body: "@smolpaws codex look at this", repoId: 42, createdAt: "2026-12-02T00:00:00Z" };

test("routerOwnsMention: an in-scope command after activation belongs to intake", () => {
  assert.equal(routerOwnsMention(ACTIVE, COMMAND), true);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, createdAt: "2026-12-01T00:00:00Z" }), true, "activation is inclusive");
});

test("routerOwnsMention: nothing belongs to intake when the router is unbound or off", () => {
  assert.equal(routerOwnsMention({ ...ON, ROUTER_ALLOWED_REPO_IDS: "42", GITHUB_USER_TOKEN: "t" }, COMMAND), false, "no bindings");
  assert.equal(routerOwnsMention({ ...ACTIVE, RUN_LOGS: undefined }, COMMAND), false, "DB without RUN_LOGS");
  assert.equal(routerOwnsMention({ ...BOUND, ROUTER_ALLOWED_REPO_IDS: "42" }, COMMAND), false, "bound, intake off");
  assert.equal(routerOwnsMention({ ...ACTIVE, ROUTER_INTAKE_ENABLED: "false" }, COMMAND), false, "intake switch off");
  assert.equal(routerOwnsMention({ ...ACTIVE, ROUTER_ACTIVATION_TIME: undefined }, COMMAND), false, "no activation time");
  assert.equal(routerOwnsMention({ ...ACTIVE, GITHUB_USER_TOKEN: undefined }, COMMAND), false, "no token, intake cannot run");
});

test("routerOwnsMention: before activation, unknown time, other repo or no command is not intake's", () => {
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, createdAt: "2026-11-30T23:59:59Z" }), false);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, createdAt: undefined }), false);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, createdAt: "not a time" }), false);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, repoId: 7 }), false);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, repoId: undefined }), false);
  assert.equal(routerOwnsMention(ACTIVE, { ...COMMAND, body: "@smolpaws can you help?" }), false);
});
