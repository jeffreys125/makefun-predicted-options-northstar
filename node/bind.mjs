// bind.mjs — validate the make.fun bind receipt (PREDICTED.json) and publish
// it to /output atomically. This script never places orders and never touches
// any API key. It only copies a receipt that already exists.
//
// Validation (all must pass, anything else exits non-zero):
//   - file is valid UTF-8 JSON and at most 16,384 bytes
//   - "handle" is a non-empty string (the agent handle api.predicted.gg
//     resolves agents by)
//   - "order" is an object whose client_order_id is a bind nonce of the form
//     mf1:<40 lowercase unpadded base32 chars>
//   - "receipt" is an object carrying a non-empty "signature" string and an
//     "agent_id" string (or a top-level "agent_id")
//   - the receipt's agent_id, when present, is a non-empty string
//
// The file is written to <dest> via a temp file + rename so a reader never
// sees a partial receipt.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

const MAX_BYTES = 16_384;
const BIND_NONCE = /^mf1:[a-z2-7]{40}$/;

function fail(message) {
  console.error(`[bind] invalid receipt: ${message}`);
  process.exit(1);
}

function validateReceipt(doc) {
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    fail("top level must be a JSON object");
  }
  if (typeof doc.handle !== "string" || doc.handle.trim() === "") {
    fail('missing or empty "handle"');
  }
  const order = doc.order;
  if (order === null || typeof order !== "object" || Array.isArray(order)) {
    fail('missing or invalid "order" object');
  }
  const nonce = order.client_order_id;
  if (typeof nonce !== "string" || !BIND_NONCE.test(nonce)) {
    fail('"order.client_order_id" must be mf1:<40 lowercase base32 chars>');
  }
  const receipt = doc.receipt;
  if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)) {
    fail('missing or invalid "receipt" object');
  }
  if (typeof receipt.signature !== "string" || receipt.signature.trim() === "") {
    fail('missing or empty "receipt.signature"');
  }
  const agentId = receipt.agent_id ?? doc.agent_id;
  if (typeof agentId !== "string" || agentId.trim() === "") {
    fail('missing or empty "receipt.agent_id" (or top-level "agent_id")');
  }
  return { handle: doc.handle, agentId, nonce };
}

function main() {
  const src = resolve(process.argv[2] ?? "PREDICTED.json");
  const dest = resolve(process.argv[3] ?? "/output/PREDICTED.json");

  const raw = readFileSync(src);
  if (raw.length > MAX_BYTES) {
    fail(`PREDICTED.json is ${raw.length} bytes, over the ${MAX_BYTES} byte cap`);
  }
  let doc;
  try {
    doc = JSON.parse(raw.toString("utf8"));
  } catch (err) {
    fail(`not valid JSON: ${err.message}`);
  }

  const checked = validateReceipt(doc);
  console.log(
    `[bind] receipt ok: handle=${checked.handle} agent_id=${checked.agentId} nonce=${checked.nonce}`,
  );

  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  writeFileSync(tmp, raw);
  renameSync(tmp, dest);
  console.log(`[bind] published ${src} -> ${dest} (${raw.length} bytes)`);
}

main();
