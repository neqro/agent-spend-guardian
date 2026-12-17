import { test } from "node:test";
import assert from "node:assert/strict";
import { patchValidateSimulationEvents } from "../src/facilitator-event-patch.js";

function ev(topic, { successful = true, type = "contract" } = {}) {
  return {
    inSuccessfulContractCall: successful,
    event: {
      type: { name: type },
      body: { v0: { topics: [{ sym: { toString: () => topic } }] } },
    },
  };
}

function fakeScheme() {
  return {
    seen: null,
    validateSimulationEvents(events) {
      this.seen = events;
      if (events.length === 0) {
        return { isValid: false, invalidReason: "invalid_exact_stellar_payload_no_transfer_events" };
      }
      if (events.length > 1) {
        return { isValid: false, invalidReason: "invalid_exact_stellar_payload_multiple_transfers" };
      }
      return undefined;
    },
  };
}

test("smart-account auth events before transfer are skipped", () => {
  const scheme = patchValidateSimulationEvents(fakeScheme());
  const transfer = ev("transfer");
  const result = scheme.validateSimulationEvents(
    [ev("fn_call"), ev("verify"), ev("spending_limit_enforced"), transfer],
    "from", "to", 100000n, "asset",
  );
  assert.equal(result, undefined);
  assert.deepEqual(scheme.seen, [transfer]);
});

test("transfer event from failed subcall is ignored", () => {
  const scheme = patchValidateSimulationEvents(fakeScheme());
  const transfer = ev("transfer");
  const result = scheme.validateSimulationEvents(
    [ev("transfer", { successful: false }), transfer],
    "from", "to", 100000n, "asset",
  );
  assert.equal(result, undefined);
  assert.deepEqual(scheme.seen, [transfer]);
});

test("no transfer event still fails closed", () => {
  const scheme = patchValidateSimulationEvents(fakeScheme());
  const result = scheme.validateSimulationEvents(
    [ev("spending_limit_enforced")],
    "from", "to", 100000n, "asset",
  );
  assert.equal(result.isValid, false);
  assert.equal(result.invalidReason, "invalid_exact_stellar_payload_no_transfer_events");
});

test("two successful transfers still rejected as multiple", () => {
  const scheme = patchValidateSimulationEvents(fakeScheme());
  const result = scheme.validateSimulationEvents(
    [ev("transfer"), ev("transfer")],
    "from", "to", 100000n, "asset",
  );
  assert.equal(result.invalidReason, "invalid_exact_stellar_payload_multiple_transfers");
});
