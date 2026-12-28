// Bind-by-receipt helper for predicted-options-all-week-01 (Node 22+, stdlib only).
//
// Computes the deterministic 44-character bind nonce, places one 24/7
// far-below-touch resting limit buy on BTC-USD (asset_class "crypto",
// qty "0.0001", limit_price "1", time_in_force "gtc") on predicted.gg, and
// writes PREDICTED.json ({ handle, order, receipt }) at the repository root.
// The resting order never fills, so it adds no fill and cannot break the
// options-only asset-class purity gate.
//
// Required env (never commit keys):
//   CT_API_KEY             API key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID     make.fun account id of the entrant
//   PREDICTED_AGENT_ID     fresh agent id (agt_...)
//   PREDICTED_AGENT_HANDLE fresh agent handle
// Optional env:
//   PREDICTED_API_URL      API base (default https://api.predicted.gg)
//   COMPETITION_SLUG       default predicted-options-all-week-01
//   PREDICTED_OUT          output path (default ../PREDICTED.json)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 of a byte buffer. */
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** mf1:<40-char base32> nonce binding slug + account + agent. */
export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing env ${name}`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-options-all-week-01';
  const handle = need('PREDICTED_AGENT_HANDLE');
  const nonce = bindNonce(slug, need('MAKEFUN_ACCOUNT_ID'), need('PREDICTED_AGENT_ID'));
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${need('CT_API_KEY')}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) {
    throw new Error('unexpected response: expected { order, receipt }');
  }
  writeFileSync(
    outPath,
    `${JSON.stringify({ handle, order: accepted.order, receipt: accepted.receipt }, null, 2)}\n`,
    'utf8',
  );
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
