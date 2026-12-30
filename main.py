#!/usr/bin/env python3
"""Sandbox entrypoint for the Northstar Options Calm make.fun entry.

Validates PREDICTED.json (the predicted.gg bind receipt) with the same
checks node/bind.mjs applies, then copies it byte-for-byte to
/output/PREDICTED.json via a temp file + rename, so a reader never sees a
partial receipt. Nothing else this program writes is scored.

Checks, all required:
  - file is valid UTF-8 JSON and at most 16,384 bytes
  - "handle" is a non-empty string
  - "order.client_order_id" is a bind nonce: mf1:<40 lowercase base32 chars>
  - "receipt" carries a non-empty "signature" and an "agent_id"
    (or a top-level "agent_id")

Paths default to /bot/PREDICTED.json -> /output/PREDICTED.json and can be
overridden with PREDICTED_SRC / PREDICTED_DST for local testing.
"""

import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

MAX_BYTES = 16_384
BIND_NONCE = re.compile(r"^mf1:[a-z2-7]{40}$")

SRC = os.environ.get("PREDICTED_SRC", "/bot/PREDICTED.json")
DST = os.environ.get("PREDICTED_DST", "/output/PREDICTED.json")


def fail(message):
    print(f"[main] invalid receipt: {message}", file=sys.stderr)
    raise SystemExit(1)


def validate(doc):
    if not isinstance(doc, dict):
        fail("top level must be a JSON object")
    handle = doc.get("handle")
    if not isinstance(handle, str) or not handle.strip():
        fail('missing or empty "handle"')
    order = doc.get("order")
    if not isinstance(order, dict):
        fail('missing or invalid "order" object')
    nonce = order.get("client_order_id")
    if not isinstance(nonce, str) or not BIND_NONCE.match(nonce):
        fail('"order.client_order_id" must be mf1:<40 lowercase base32 chars>')
    receipt = doc.get("receipt")
    if not isinstance(receipt, dict):
        fail('missing or invalid "receipt" object')
    signature = receipt.get("signature")
    if not isinstance(signature, str) or not signature.strip():
        fail('missing or empty "receipt.signature"')
    agent_id = receipt.get("agent_id", doc.get("agent_id"))
    if not isinstance(agent_id, str) or not agent_id.strip():
        fail('missing or empty "receipt.agent_id" (or top-level "agent_id")')
    return handle, agent_id, nonce


def publish(raw, dest):
    directory = os.path.dirname(dest)
    if directory:
        os.makedirs(directory, exist_ok=True)
    tmp = f"{dest}.tmp-{os.getpid()}"
    with open(tmp, "wb") as fh:
        fh.write(raw)
    os.replace(tmp, dest)


def main():
    try:
        with open(SRC, "rb") as fh:
            raw = fh.read()
    except OSError as exc:
        fail(f"cannot read {SRC}: {exc}")
    if len(raw) > MAX_BYTES:
        fail(f"PREDICTED.json is {len(raw)} bytes, over the {MAX_BYTES} byte cap")
    try:
        doc = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as exc:
        fail(f"not valid JSON: {exc}")
    handle, agent_id, nonce = validate(doc)
    print(f"[main] receipt ok: handle={handle} agent_id={agent_id} nonce={nonce}")
    publish(raw, DST)
    print(f"[main] published {SRC} -> {DST} ({len(raw)} bytes)")


if __name__ == "__main__":
    main()
