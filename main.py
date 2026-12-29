#!/usr/bin/env python3
"""Northstar Options Calm -- sandbox entrypoint.

The race harness runs this file and expects the signed predicted.gg agent
binding (PREDICTED.json, sitting next to this script) to show up in the
sandbox output directory. That is all this file does: read one local JSON
document and publish a copy of it. It places no orders, signs nothing,
and makes no network calls.
"""

import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path


def locate_binding() -> Path:
    """The binding lives beside this entrypoint in the repo checkout."""
    return Path(__file__).resolve().parent / "PREDICTED.json"


def output_dir() -> Path:
    """Sandbox output dir; overridable for local testing."""
    if len(sys.argv) > 1:
        return Path(sys.argv[1])
    return Path(os.environ.get("OUTPUT_DIR", "/output"))


def validate(binding) -> list:
    """Collect problems with a binding; empty list means it is usable.

    A binding is only worth publishing if it actually carries the signed
    receipt that ties this repo to the predicted.gg agent, plus the order
    the receipt refers to.
    """
    problems = []
    if not isinstance(binding, dict):
        return ["binding is not a JSON object"]
    receipt = binding.get("receipt")
    if not isinstance(receipt, dict):
        problems.append("missing receipt object")
    else:
        for field in ("agent_id", "order_id", "signature", "commitment"):
            if not receipt.get(field):
                problems.append(f"receipt missing {field}")
    order = binding.get("order")
    if not isinstance(order, dict):
        problems.append("missing order object")
    else:
        for field in ("id", "agent_id", "symbol"):
            if not order.get(field):
                problems.append(f"order missing {field}")
        if isinstance(receipt, dict) and receipt.get("order_id") and order.get("id"):
            if receipt["order_id"] != order["id"]:
                problems.append("receipt order_id does not match order id")
    return problems


def main() -> int:
    source = locate_binding()
    if not source.is_file():
        print(f"binding missing: {source}", file=sys.stderr)
        return 1

    with source.open("r", encoding="utf-8") as fh:
        binding = json.load(fh)

    problems = validate(binding)
    if problems:
        for problem in problems:
            print(f"invalid binding: {problem}", file=sys.stderr)
        return 2

    dest_dir = output_dir()
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / "PREDICTED.json"
    # Write to a temp file in the same directory and rename, so a reader
    # never sees a half-written binding.
    payload = (json.dumps(binding, indent=2) + "\n").encode("utf-8")
    digest = hashlib.sha256(payload).hexdigest()[:16]
    fd, tmp_name = tempfile.mkstemp(dir=dest_dir, prefix=".PREDICTED.", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
        os.replace(tmp_name, dest)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    handle = binding.get("handle", "?")
    order = binding.get("order", {}) or {}
    print(f"published PREDICTED.json for {handle}: "
          f"order {order.get('id', '?')} ({order.get('symbol', '?')}) "
          f"-> {dest} sha256:{digest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
