// Vendor patch for @x402/stellar <=2.34.0 validateSimulationEvents.
//
// Upstream rejects on ANY contract event whose first topic is not
// "transfer". Smart-account __check_auth (verifier + spending-limit
// policy) emits such events before the token transfer, so every
// smart-account payment fails verify with
// invalid_exact_stellar_payload_event_not_transfer.
//
// This mirrors the upstream fix in x402-foundation/x402 PR #4796
// (issue #3764): skip non-transfer contract events and events from
// failed subcalls, keep the asset/from/to/amount checks fail-closed
// in the original validator. Remove once the fix ships in a release
// we depend on.

function isSuccessfulTransferEvent(diagnosticEvent) {
  try {
    if (diagnosticEvent.inSuccessfulContractCall === false) return false;
    const event = diagnosticEvent.event;
    if (event.type.name !== "contract") return false;
    const topics = event.body.v0.topics;
    return topics[0]?.sym?.toString() === "transfer";
  } catch {
    return false;
  }
}

export function patchValidateSimulationEvents(scheme) {
  const originalValidate = scheme.validateSimulationEvents.bind(scheme);
  scheme.validateSimulationEvents = (events, from, to, amount, asset) => {
    const transferOnly = events.filter(isSuccessfulTransferEvent);
    return originalValidate(transferOnly, from, to, amount, asset);
  };
  return scheme;
}
