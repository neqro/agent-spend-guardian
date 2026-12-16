// Hash-chained receipt ledger: every settled payment AND every blocked
// attempt is appended as an entry linked to the previous entry's hash.
// Tampering with, deleting or reordering history breaks the chain.
// Once a day the Merkle root of that day's entries is anchored on Stellar
// as a tx memo hash (scripts/anchor-ledger.js), so "the agent did not
// spend" is provable to anyone: recompute the root, compare with the memo.
import { createHash } from "node:crypto";

export const GENESIS_HASH = "0".repeat(64);

export function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Deterministic JSON: object keys sorted recursively. */
export function canonical(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
}

export function entryHash(entry) {
  const { hash, ...unsigned } = entry;
  return sha256Hex(canonical(unsigned));
}

/** Append an entry to the chain (mutates `entries`), returns the entry. */
export function appendEntry(entries, { ts, type, ...payload }) {
  const prev = entries[entries.length - 1];
  const entry = {
    seq: entries.length,
    ts,
    type,
    ...payload,
    prevHash: prev ? prev.hash : GENESIS_HASH,
  };
  entry.hash = entryHash(entry);
  entries.push(entry);
  return entry;
}

/** Recompute the whole chain. Any edit/delete/reorder is detected. */
export function verifyChain(entries) {
  const errors = [];
  let prevHash = GENESIS_HASH;
  entries.forEach((entry, i) => {
    if (entry.seq !== i) errors.push(`entry ${i}: seq is ${entry.seq}`);
    if (entry.prevHash !== prevHash) errors.push(`entry ${i}: prevHash does not link to previous entry`);
    if (entryHash(entry) !== entry.hash) errors.push(`entry ${i}: hash mismatch (content tampered)`);
    prevHash = entry.hash;
  });
  return { ok: errors.length === 0, errors, head: prevHash, entries: entries.length };
}

/** Merkle root over hex hashes; odd level duplicates the last node. */
export function merkleRoot(hashes) {
  if (hashes.length === 0) return null;
  let level = [...hashes];
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] ?? left;
      next.push(sha256Hex(Buffer.concat([Buffer.from(left, "hex"), Buffer.from(right, "hex")])));
    }
    level = next;
  }
  return level[0];
}

/**
 * Merkle root of one day's entries (UTC date, YYYY-MM-DD).
 * throughSeq pins the root to the entries that existed at anchor time, so
 * later same-day entries do not invalidate an anchor already on-chain.
 */
export function dailyRoot(entries, date, throughSeq = Infinity) {
  const hashes = entries
    .filter((e) => e.ts?.startsWith(date) && e.seq <= throughSeq)
    .map((e) => e.hash);
  return hashes.length ? { root: merkleRoot(hashes), count: hashes.length } : null;
}

/** Verify chain + every recorded anchor root against the ledger. */
export function verifyLedgerState(state) {
  const entries = state?.ledger ?? [];
  const chain = verifyChain(entries);
  const anchors = (state?.anchors ?? []).map((anchor) => {
    const recomputed = dailyRoot(entries, anchor.date, anchor.throughSeq);
    return { ...anchor, rootMatches: recomputed?.root === anchor.root, entriesAnchored: recomputed?.count ?? 0 };
  });
  return {
    ok: chain.ok && anchors.every((a) => a.rootMatches),
    chain,
    anchors,
    dates: [...new Set(entries.map((e) => e.ts?.slice(0, 10)))].map((date) => ({
      date,
      ...dailyRoot(entries, date),
    })),
  };
}
