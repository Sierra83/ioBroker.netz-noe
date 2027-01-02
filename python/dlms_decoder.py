"""Decoder for the observed Kaifa MA309 M-Bus/DLMS push profile."""

from datetime import datetime, timedelta, timezone

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes


# OBIS code: (state name, expected COSEM unit)
OBIS = {
    "0100010800FF": ("Bezug", 0x1E),
    "0100020800FF": ("Einspeisung", 0x1E),
    "0100010700FF": ("MomentanleistungP", 0x1B),
    "0100020700FF": ("MomentanleistungN", 0x1B),
    "0100200700FF": ("SpannungL1", 0x23),
    "0100340700FF": ("SpannungL2", 0x23),
    "0100480700FF": ("SpannungL3", 0x23),
    "01001F0700FF": ("StromL1", 0x21),
    "0100330700FF": ("StromL2", 0x21),
    "0100470700FF": ("StromL3", 0x21),
    "01000D0700FF": ("Leistungsfaktor", 0xFF),
}

UNSIGNED_TYPES = {
    0x06: 4,
    0x12: 2,
    0x15: 8
}


class Reader:
    """Bounded reader for the A-XDR fields used by this meter."""

    def __init__(self, data):
        self.data = bytes(data)
        self.pos = 0

    def take(self, size):
        end = self.pos + size

        if size < 0 or end > len(self.data):
            raise ValueError("Truncated DLMS data.")

        value = self.data[self.pos:end]
        self.pos = end

        return value

    def byte(self):
        return self.take(1)[0]

    def expect(self, wanted):
        if self.byte() != wanted:
            raise ValueError("Unexpected DLMS data type.")

    def length(self):
        first = self.byte()

        if first < 0x80:
            return first

        size = first & 0x7F

        if not 1 <= size <= 2:
            raise ValueError("Unsupported DLMS length.")

        value = int.from_bytes(self.take(size), "big")

        if value < 0x80 or (size == 2 and value < 0x100):
            raise ValueError("Invalid DLMS length encoding.")

        return value

    def octets(self):
        self.expect(0x09)
        return self.take(self.length())

    def uint(self):
        width = UNSIGNED_TYPES.get(self.byte())

        if width is None:
            raise ValueError("Unsupported DLMS numeric type.")

        return int.from_bytes(self.take(width), "big")

    def finish(self):
        if self.pos != len(self.data):
            raise ValueError("Unexpected trailing DLMS data.")


def mbus_payload(telegram):
    """Validate and join the two observed wired M-Bus frames."""

    reader = Reader(telegram)
    payload = bytearray()

    for marker in (0x00, 0x11):

        header = reader.take(4)
        start, length, repeated, second_start = header

        if (
            start != 0x68
            or second_start != 0x68
            or length != repeated
            or length < 5
        ):
            raise ValueError("Invalid M-Bus frame header.")

        body = reader.take(length)
        checksum, end = reader.take(2)

        if (sum(body) & 0xFF) != checksum or end != 0x16:
            raise ValueError("Invalid M-Bus frame checksum or delimiter.")

        if body[:5] != bytes((0x53, 0xFF, marker, 0x01, 0x67)):
            raise ValueError("Unsupported M-Bus frame profile.")

        payload.extend(body[5:])

    reader.finish()

    return bytes(payload)


def decrypt_pdu(pdu, key):
    """Decrypt DLMS general-glo-ciphering, encryption-only suite 0."""

    if len(key) != 16:
        raise ValueError("Invalid AES-128 key length.")

    reader = Reader(pdu)

    reader.expect(0xDB)

    title = reader.take(reader.length())
    service = reader.take(reader.length())

    reader.finish()

    if len(title) != 8 or len(service) < 6:
        raise ValueError("Invalid DLMS ciphering header.")

    if service[0] != 0x20:
        raise ValueError("Unsupported DLMS security mode; expected 0x20.")

    # GCM's encryption-only GCTR operation starts at IV || 0x00000002.
    # This profile carries no authentication tag.
    counter = title + service[1:5] + b"\x00\x00\x00\x02"

    decryptor = Cipher(
        algorithms.AES(key),
        modes.CTR(counter)
    ).decryptor()

    return decryptor.update(service[5:]) + decryptor.finalize()


def meter_datetime(data):
    """Convert the COSEM date-time octets to UTC, or None if unusable."""

    if len(data) != 12:
        return None

    deviation = int.from_bytes(data[9:11], "big", signed=True)

    # Deviation is local time to UTC in minutes. The observed Kaifa
    # winter-time offset is -60. 0x8000 means unspecified.
    if not -720 <= deviation <= 720 or data[11] not in (0x00, 0x80):
        return None

    hundredths = 0 if data[8] == 0xFF else data[8]

    if hundredths > 99:
        return None

    try:
        local = datetime(
            int.from_bytes(data[:2], "big"),
            data[2], data[3], data[5], data[6], data[7],
            hundredths * 10000,
            tzinfo=timezone(timedelta(minutes=-deviation))
        )
        return local.astimezone(timezone.utc).isoformat()
    except (ValueError, OverflowError):
        return None


def parse_notification_with_timestamp(data):
    """Read the OBIS/value/scaler triples in a DLMS DataNotification."""

    reader = Reader(data)

    reader.expect(0x0F)

    # Long invoke ID and priority
    reader.take(4)

    date_length = reader.length()

    if date_length not in (0, 12):
        raise ValueError("Invalid DLMS notification timestamp.")

    reader.take(date_length)

    reader.expect(0x02)

    count = reader.length()

    if not 35 <= count <= 100 or (count - 2) % 3:
        raise ValueError("Unsupported DLMS notification structure.")

    meter_time = reader.octets()
    if len(meter_time) != 12:
        raise ValueError("Invalid meter timestamp.")

    values = {}
    seen = set()

    for _ in range((count - 2) // 3):

        code = reader.octets()

        if len(code) != 6 or code in seen:
            raise ValueError("Invalid or duplicate OBIS identifier.")

        seen.add(code)

        raw = reader.uint()

        reader.expect(0x02)

        if reader.length() != 2:
            raise ValueError("Invalid scaler/unit structure.")

        reader.expect(0x0F)

        exponent = int.from_bytes(
            reader.take(1),
            "big",
            signed=True
        )

        reader.expect(0x16)

        unit = reader.byte()

        measurement = OBIS.get(code.hex().upper())

        if measurement is None:
            continue

        name, expected_unit = measurement

        if unit != expected_unit or not -9 <= exponent <= 9:
            raise ValueError("Invalid measurement unit or scaler.")

        value = raw * (10 ** exponent)

        if name in ("Bezug", "Einspeisung"):
            value /= 1000

        values[name] = round(value, 6)

    # Meter identifier is intentionally not exposed.
    if not reader.octets():
        raise ValueError("Missing meter identifier.")

    reader.finish()

    if not all(name in values for name, _ in OBIS.values()):
        raise ValueError("Incomplete meter readings.")

    values["WirkleistungGesamt"] = (
        values["MomentanleistungP"]
        - values["MomentanleistungN"]
    )

    return values, meter_datetime(meter_time)


def parse_notification(data):
    """Decode measurements without exposing the meter identifier."""

    return parse_notification_with_timestamp(data)[0]


def decode_telegram_with_timestamp(telegram, key):
    """Decode measurements and the meter clock from a validated telegram."""

    return parse_notification_with_timestamp(
        decrypt_pdu(
            mbus_payload(telegram),
            key
        )
    )


def decode_telegram(telegram, key):
    """Decode a complete, validated two-frame telegram."""

    return decode_telegram_with_timestamp(telegram, key)[0]
