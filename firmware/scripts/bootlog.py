#!/usr/bin/env python3
"""Reset the board and save its serial output to firmware/logs/.

Usage: python firmware/scripts/bootlog.py [--port /dev/ttyACM0] [--seconds 20]
Needs pyserial (included in the ESP-IDF Python env: `. scripts/idf-env.sh`).
"""

import argparse
import datetime as dt
import os
import pathlib
import sys
import time

import serial

LOG_DIR = pathlib.Path(__file__).resolve().parents[1] / "logs"


def reset(port: str) -> None:
    # USB-Serial-JTAG: RTS high with DTR low holds the chip in reset.
    with serial.Serial(port) as s:
        s.dtr = False
        s.rts = True
        time.sleep(0.1)
        s.rts = False


def open_when_ready(port: str, timeout: float) -> serial.Serial:
    # The USB device re-enumerates after a chip reset.
    deadline = time.monotonic() + timeout
    while True:
        try:
            s = serial.Serial(port, 115200, timeout=0.2)
            s.dtr = False
            s.rts = False
            return s
        except (serial.SerialException, OSError):
            if time.monotonic() > deadline:
                raise
            time.sleep(0.05)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--port", default=os.environ.get("PORT", "/dev/ttyACM0"))
    ap.add_argument("--seconds", type=float, default=20)
    ap.add_argument("--no-reset", action="store_true", help="capture without resetting")
    args = ap.parse_args()

    LOG_DIR.mkdir(exist_ok=True)
    out = LOG_DIR / f"boot-{dt.datetime.now():%Y%m%d-%H%M%S}.log"

    if not args.no_reset:
        reset(args.port)
        time.sleep(0.3)
    s = open_when_ready(args.port, 5)
    end = time.monotonic() + args.seconds
    with s, out.open("wb") as f:
        while time.monotonic() < end:
            try:
                chunk = s.read(4096)
            except serial.SerialException:
                s.close()
                s = open_when_ready(args.port, 5)
                continue
            if chunk:
                f.write(chunk)
                sys.stdout.buffer.write(chunk)
                sys.stdout.flush()
    print(f"\nbootlog: saved {out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
