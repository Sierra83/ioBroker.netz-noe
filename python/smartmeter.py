import argparse
import json
import sys
import time
import serial

from getpass import getpass
from datetime import datetime, timezone
from dlms_decoder import decode_telegram_with_timestamp


def log(text):
    print(text, file=sys.stderr, flush=True)


def output(data):
    print(
        json.dumps(data, ensure_ascii=False),
        flush=True
    )


def extract_frames(buffer):
    """Extract valid frames from the serial receive buffer."""

    frames = []

    while buffer:

        start = buffer.find(b"\x68")

        if start == -1:
            buffer.clear()
            break

        if start > 0:
            del buffer[:start]

        if len(buffer) < 4:
            break

        length = buffer[1]

        if (
            buffer[2] != length
            or buffer[3] != 0x68
            or length < 5
        ):
            del buffer[0]
            continue

        frame_length = length + 6

        if len(buffer) < frame_length:
            break

        frame = bytes(buffer[:frame_length])

        if frame[-1] != 0x16:
            del buffer[0]
            continue

        checksum = sum(frame[4:-2]) & 0xFF

        if checksum != frame[-2]:
            del buffer[0]
            continue

        frames.append(frame)
        del buffer[:frame_length]

    return frames


def run(args, key):
    """Read and decode smart meter telegrams continuously."""

    while True:

        try:

            buffer = bytearray()

            first_frame = None
            first_received = 0

            with serial.Serial(
                port=args.port,
                baudrate=args.baudrate,
                bytesize=serial.EIGHTBITS,
                parity=serial.PARITY_NONE,
                stopbits=serial.STOPBITS_ONE,
                timeout=1
            ) as ser:

                log("Serial port opened.")

                last_valid = time.monotonic()

                while True:

                    data = ser.read(
                        min(ser.in_waiting or 1, 4096)
                    )

                    if data:

                        buffer.extend(data)

                        for frame in extract_frames(buffer):

                            # First M-Bus frame
                            if frame[4:9] == b"\x53\xff\x00\x01\x67":

                                first_frame = frame
                                first_received = time.monotonic()

                                continue

                            # Second M-Bus frame
                            if frame[4:9] == b"\x53\xff\x11\x01\x67":

                                if first_frame is None:
                                    continue

                                if time.monotonic() - first_received > 5:

                                    first_frame = None
                                    continue

                                telegram = first_frame + frame
                                first_frame = None

                                try:

                                    values, meter_timestamp = decode_telegram_with_timestamp(
                                        telegram,
                                        key
                                    )

                                    output({
                                        "type": "data",
                                        "timestamp": datetime.now(
                                            timezone.utc
                                        ).isoformat(),
                                        "meterTimestamp": meter_timestamp,
                                        "values": values
                                    })

                                    last_valid = time.monotonic()

                                except ValueError as err:

                                    log(
                                        f"Decoding error: {err}"
                                    )

                            else:

                                first_frame = None

                    if time.monotonic() - last_valid > args.timeout:

                        raise TimeoutError(
                            "No valid smart meter telegrams received."
                        )

        except (OSError, serial.SerialException) as err:

            log(f"Connection error: {err}")

            output({
                "type": "status",
                "connected": False,
                "error": str(err)
            })

            log("Reconnecting in 5 seconds.")

            time.sleep(5)


def main():

    parser = argparse.ArgumentParser(
        description="Read Kaifa MA309 smart meter telegrams."
    )

    parser.add_argument(
        "--port",
        default="/dev/ttyUSB_EVN"
    )

    parser.add_argument(
        "--baudrate",
        type=int,
        default=2400
    )

    parser.add_argument(
        "--timeout",
        type=int,
        default=30
    )

    parser.add_argument(
        "--stdin-key",
        action="store_true"
    )

    args = parser.parse_args()

    if args.baudrate <= 0 or args.timeout <= 0:

        parser.error(
            "Baud rate and timeout must be greater than zero."
        )

    if args.stdin_key:
        key_text = sys.stdin.readline().strip()
    else:
        key_text = getpass("EVN key: ").strip()

    try:

        if len(key_text) != 32:
            raise ValueError()

        key = bytes.fromhex(key_text)

        if len(key) != 16:
            raise ValueError()

    except ValueError:

        log("Invalid AES-128 key.")
        return 1

    try:

        run(args, key)

    except KeyboardInterrupt:

        log("Program stopped.")

    return 0


if __name__ == "__main__":

    sys.exit(main())