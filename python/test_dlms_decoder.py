"""Offline regression tests for the Kaifa MA309 decoder."""

import unittest

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from dlms_decoder import (
    decode_telegram, decode_telegram_with_timestamp, meter_datetime
)


KEY = bytes(range(16))
TITLE = b"TEST0001"
COUNTER = b"\x00\x00\x00\x01"
TIMESTAMP = bytes.fromhex("07EA0101040C0000FF800000")

# Synthetic test data: OBIS, value size, raw value, scaler, unit.
MEASUREMENTS = [
    ("0100010800FF", 4, 1234567, 0, 0x1E),
    ("0100020800FF", 4, 250000, 0, 0x1E),
    ("0100010700FF", 4, 987, 0, 0x1B),
    ("0100020700FF", 4, 123, 0, 0x1B),
    ("0100200700FF", 2, 2301, -1, 0x23),
    ("0100340700FF", 2, 2312, -1, 0x23),
    ("0100480700FF", 2, 2299, -1, 0x23),
    ("01001F0700FF", 2, 123, -2, 0x21),
    ("0100330700FF", 2, 234, -2, 0x21),
    ("0100470700FF", 2, 345, -2, 0x21),
    ("01000D0700FF", 2, 999, -3, 0xFF),
]

EXPECTED = {
    "Bezug": 1234.567,
    "Einspeisung": 250.0,
    "MomentanleistungP": 987,
    "MomentanleistungN": 123,
    "SpannungL1": 230.1,
    "SpannungL2": 231.2,
    "SpannungL3": 229.9,
    "StromL1": 1.23,
    "StromL2": 2.34,
    "StromL3": 3.45,
    "Leistungsfaktor": 0.999,
    "WirkleistungGesamt": 864,
}


def length(value):
    if value < 128:
        return bytes([value])

    size = (value.bit_length() + 7) // 8

    return bytes([0x80 | size]) + value.to_bytes(size, "big")


def octets(value):
    return b"\x09" + length(len(value)) + value


def notification(measurements, meter_time=TIMESTAMP):

    data = bytearray(b"\x0f\x00\x00\x00\x01")

    data += length(len(TIMESTAMP)) + TIMESTAMP
    data += b"\x02" + length(2 + 3 * len(measurements))
    data += octets(meter_time)

    for code, width, raw, scaler, unit in measurements:

        tag = {2: 0x12, 4: 0x06, 8: 0x15}[width]

        data += octets(bytes.fromhex(code))
        data += bytes([tag]) + raw.to_bytes(width, "big")

        data += b"\x02\x02\x0f" + scaler.to_bytes(
            1, "big", signed=True
        )

        data += bytes([0x16, unit])

    data += octets(b"TESTMETER001")

    return bytes(data)


def frame(marker, payload):

    body = bytes([0x53, 0xFF, marker, 0x01, 0x67]) + payload
    size = len(body)

    return (
        bytes([0x68, size, size, 0x68])
        + body
        + bytes([sum(body) & 0xFF, 0x16])
    )


def telegram(measurements=MEASUREMENTS, security=0x20, tail=b"",
             meter_time=TIMESTAMP):

    plain = notification(measurements, meter_time) + tail

    # Generate GCM ciphertext independently of the decoder.
    # This meter profile transmits only ciphertext, without the tag.
    encrypted = AESGCM(KEY).encrypt(
        TITLE + COUNTER,
        plain,
        None
    )[:-16]

    service = bytes([security]) + COUNTER + encrypted

    pdu = (
        b"\xdb" + length(len(TITLE)) + TITLE
        + length(len(service)) + service
    )

    return frame(0x00, pdu[:245]) + frame(0x11, pdu[245:])


class TestDecoder(unittest.TestCase):

    def test_all_measurements(self):

        packet = telegram()

        self.assertEqual(len(packet), 282)
        self.assertEqual(decode_telegram(packet, KEY), EXPECTED)

    def test_meter_timestamp_winter(self):
        stamp = bytes.fromhex("07EA0C1F04060C2D00FFC400")
        values, timestamp = decode_telegram_with_timestamp(
            telegram(meter_time=stamp), KEY
        )
        self.assertEqual(values, EXPECTED)
        self.assertEqual(timestamp, "2026-12-31T05:12:45+00:00")

    def test_meter_timestamp_summer_and_repeated_hour(self):
        summer = bytes.fromhex("07EB0A1F07021E0000FF8880")
        winter = bytes.fromhex("07EB0A1F07021E0000FFC400")
        self.assertEqual(meter_datetime(summer), "2027-10-31T00:30:00+00:00")
        self.assertEqual(meter_datetime(winter), "2027-10-31T01:30:00+00:00")

    def test_unusable_meter_timestamp_keeps_measurements(self):
        values, timestamp = decode_telegram_with_timestamp(telegram(), KEY)
        self.assertEqual(values, EXPECTED)
        self.assertIsNone(timestamp)
        self.assertIsNone(meter_datetime(bytes.fromhex("07EA0C1F04060C2D00FFC401")))
        self.assertIsNone(meter_datetime(bytes.fromhex("07EA0D1F04060C2D00FFC400")))
        self.assertIsNone(meter_datetime(b""))

    def test_obis_order(self):

        self.assertEqual(
            decode_telegram(
                telegram(list(reversed(MEASUREMENTS))),
                KEY
            ),
            EXPECTED
        )

    def test_uint64(self):

        rows = list(MEASUREMENTS)

        rows[0] = ("0100010800FF", 8, 5000000000, 0, 0x1E)

        self.assertEqual(
            decode_telegram(telegram(rows), KEY)["Bezug"],
            5000000.0
        )

    def test_wrong_key(self):

        with self.assertRaises(ValueError):
            decode_telegram(telegram(), b"\xff" * 16)

    def test_invalid_key_length(self):

        with self.assertRaises(ValueError):
            decode_telegram(telegram(), b"wrong")

    def test_bad_checksum(self):

        packet = bytearray(telegram())
        packet[-2] ^= 0x01

        with self.assertRaisesRegex(ValueError, "checksum"):
            decode_telegram(packet, KEY)

    def test_truncated_telegram(self):

        with self.assertRaises(ValueError):
            decode_telegram(telegram()[:-1], KEY)

    def test_unsupported_security_mode(self):

        with self.assertRaisesRegex(ValueError, "security mode"):
            decode_telegram(telegram(security=0x30), KEY)

    def test_duplicate_obis(self):

        rows = list(MEASUREMENTS)
        rows[-1] = rows[0]

        with self.assertRaisesRegex(ValueError, "duplicate"):
            decode_telegram(telegram(rows), KEY)

    def test_missing_measurement(self):

        with self.assertRaises(ValueError):
            decode_telegram(telegram(MEASUREMENTS[:-1]), KEY)

    def test_wrong_unit(self):

        rows = list(MEASUREMENTS)
        rows[0] = ("0100010800FF", 4, 1234567, 0, 0x23)

        with self.assertRaisesRegex(ValueError, "unit or scaler"):
            decode_telegram(telegram(rows), KEY)

    def test_trailing_bytes(self):

        with self.assertRaisesRegex(ValueError, "trailing"):
            decode_telegram(telegram(tail=b"\x00"), KEY)


if __name__ == "__main__":

    unittest.main()
