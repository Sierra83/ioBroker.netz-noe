![Logo](admin/netz-noe.png)

# ioBroker.netz-noe

Local reading of Netz Niederösterreich smart meters via M-Bus
and encrypted DLMS/COSEM.

## Overview

This adapter connects Netz Niederösterreich smart meters
directly to ioBroker using the local customer interface.

All smart meter data is processed locally. No cloud account,
external API or MQTT broker is required.

## Supported devices

| Network operator | Manufacturer | Model | Status |
| --- | --- | --- | --- |
| Netz Niederösterreich | Kaifa | MA309 | Tested |

Other smart meter models and telegram formats have not
yet been verified.

## Features

- Local smart meter communication via wired M-Bus
- Integrated AES-128 DLMS/COSEM telegram decoder
- Automatic serial device detection
- Configurable serial port and baud rate
- Grid import and export readings
- Instantaneous active power
- Voltage and current for all three phases
- Power factor
- Configurable daily, monthly and yearly energy counters
- Persistent energy counter references
- Optional quarter-hour average power and monthly peak tracking
- Automatic reconnection after communication failures
- Connection monitoring and process watchdog
- Individual selection of measurements and energy counters
- Admin interface available in all 11 ioBroker languages

The decoder does not require the Gurux DLMS library.

## Requirements

- Linux-based ioBroker installation
- Node.js 22 or newer
- ioBroker js-controller 6.0.11 or newer
- ioBroker Admin 7.6.20 or newer
- Python 3 with pySerial and cryptography
- Compatible USB M-Bus interface
- Activated smart meter customer interface
- Personal 128-bit smart meter decryption key

The adapter has been tested on a Raspberry Pi 4 running
64-bit Raspberry Pi OS with Python 3.11.

On Debian-based systems, the following system packages
are required:

- `python3`
- `python3-serial`
- `python3-cryptography`

System dependencies are declared in `io-package.json`.
ioBroker installs them on supported systems when permissions allow.
No virtual environment or pip installation is required.

## Installation

Once released, the adapter can be installed using the
ioBroker Admin interface.

## Configuration

1. Connect the compatible M-Bus interface to your ioBroker host.
2. Open the adapter instance configuration.
3. Select the appropriate serial device.
4. Select the baud rate. The default is 2400 baud.
5. Enter your personal smart meter decryption key
   as 32 hexadecimal characters.
6. Select the desired measurements and energy counters.
7. Save the settings and start the adapter.

Persistent serial device paths are recommended to prevent
device assignments from changing after a system restart.

Only one application should access the serial interface
at a time.

## Measurements

All measurement states are read-only.

| State under `Messwerte` | Description | Unit |
| --- | --- | --- |
| `Bezug` | Total grid import | kWh |
| `Einspeisung` | Total grid export | kWh |
| `MomentanleistungP` | Instantaneous import power | W |
| `MomentanleistungN` | Instantaneous export power | W |
| `WirkleistungGesamt` | Net active power | W |
| `SpannungL1` | Voltage phase L1 | V |
| `SpannungL2` | Voltage phase L2 | V |
| `SpannungL3` | Voltage phase L3 | V |
| `StromL1` | Current phase L1 | A |
| `StromL2` | Current phase L2 | A |
| `StromL3` | Current phase L3 | A |
| `Leistungsfaktor` | Power factor | - |

Positive net active power indicates grid import.
Negative net active power indicates grid export.

## Energy counters

Energy counters are calculated independently for grid import
and grid export.

The corresponding channels are:

- `Energiezaehler.Bezug`
- `Energiezaehler.Einspeisung`

| State | Description |
| --- | --- |
| `Heute` | Current day |
| `Gestern` | Previous day |
| `Monat` | Current month |
| `Vormonat` | Previous month |
| `Jahr` | Current year |
| `Vorjahr` | Previous year |

All energy counters use kWh.

Period boundaries are calculated using the Europe/Vienna
time zone, including daylight saving time.

Reference values are stored persistently in ioBroker and
restored after an adapter restart.

Each enabled counter includes a corresponding
`_Vollstaendig` state indicating whether the calculated
period is considered complete.

A newly initialized counter, a meter reset or missing
measurements around a period boundary may result in
an incomplete counter.

The calculated energy counters are intended for monitoring
and visualization. They are not certified billing values.

## Peak power

Enable grid import and/or export on the **Peak power** settings tab.
The adapter calculates each fixed 15-minute average from the
difference between cumulative energy readings, interpolating at
quarter-hour boundaries when nearby samples are available.

Each enabled direction has its own channel under `Spitzenleistung`
(`Bezug` or `Einspeisung`).

| State | Description |
| --- | --- |
| `ViertelstundeAktuell` | Average power since the current quarter began |
| `ViertelstundeLetzte` | Average power during the last completed quarter |
| `Monat` | Highest valid completed quarter average in the current month |
| `Vormonat` | Highest valid completed quarter average in the previous month |
| `Monat_Zeitpunkt` | Start of the quarter with the current month peak |
| `Vormonat_Zeitpunkt` | Start of the quarter with the previous month peak |

Power values are in kW; peak timestamps are Unix milliseconds.
The `_Vollstaendig` flags indicate availability of the quarter
average or uninterrupted coverage of the completed quarters of
the corresponding month. A month started mid-period is incomplete.
Unknown power and peak timestamps are represented by null.

The adapter prefers the meter clock when it is valid and within
two minutes of the host clock; otherwise it uses the host clock.
`Spitzenleistung.Zeitquelle` indicates the selected source.
Calendar months use the Europe/Vienna time zone, including
daylight saving time. References are kept in
`Intern.Spitzenleistung` across restarts.

Gaps exceeding 15 seconds, meter resets and clock-source changes
invalidate affected quarters rather than generating artificial
peaks. Valid observed peaks remain available even for incomplete
months. If both peak directions are disabled, tracking stops.

These locally calculated estimates are not direct readings of
OBIS 1.6.0 or 2.6.0 and are not certified billing values.
For current values, also check `info.connection`.

## Connection monitoring

| State | Description |
| --- | --- |
| `info.connection` | Valid smart meter connection |
| `info.lastUpdate` | Timestamp of the most recent valid telegram |
| `info.lastError` | Most recent reported error |
| `info.telegramCount` | Number of received valid telegrams |
| `info.errorCount` | Number of reported errors |
| `info.restartCount` | Number of supervised process restarts |

The adapter automatically attempts to recover from
communication failures.

## Troubleshooting

If no measurements are received, check:

- Whether the customer interface has been activated.
- Whether the correct serial device has been selected.
- Whether the serial interface is accessible to ioBroker.
- Whether the configured baud rate is correct.
- Whether the decryption key is correct.
- Whether another application is using the serial interface.
- The adapter log and connection monitoring states.

Never publish your personal smart meter decryption key
in screenshots, logs or GitHub issues.

## Privacy and security

All smart meter readings are processed locally.

The decryption key is stored using ioBroker's encrypted
configuration mechanism.

The currently supported meter profile uses encryption-only
DLMS security mode 0x20. It does not provide a
cryptographic authentication tag.

The adapter validates the M-Bus frame checksums,
telegram structure, OBIS identifiers, measurement types
and units before accepting the decoded readings.

## Acknowledgements

Special thanks to
[greenMikeEU](https://github.com/greenMikeEU)
and the original
[SmartMeterEVNKaifaMA309](https://github.com/greenMikeEU/SmartMeterEVNKaifaMA309)
project, which provided the starting point for this adapter.

The original project is licensed under the GNU General
Public License version 3.

This adapter includes an independently implemented decoder
for the supported M-Bus/DLMS smart meter telegram format.

Python libraries:

- [pySerial](https://github.com/pyserial/pyserial)
- [cryptography](https://github.com/pyca/cryptography)

## Disclaimer

This is an independent community project.

It is not affiliated with or endorsed by Netz Niederösterreich,
EVN or Kaifa.

Product names and trademarks are used solely for identification.

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md).

## Changelog

### **WORK IN PROGRESS**

- Added optional quarter-hour average power and persistent monthly peaks for grid import and export.
- Use the meter clock for peak calculations where available.

### 0.1.3 (2027-01-01)

- Updated maintainer contact email address.

### 0.1.2 (2027-01-01)

- Removed unpublished development versions from release metadata.
- Prepared automated npm releases with Trusted Publishing.
- Archived internal development changelog.

### 0.1.1 (2027-01-01)

- Replaced Python virtual environment with system dependencies.
- Removed npm postinstall script.

## License

GNU General Public License v3.0 only (GPL-3.0-only).

Copyright (c) 2026-2027 Sierra83 <richter.dev83@gmail.com>

See the [LICENSE](LICENSE) file for the full license text.

Third-party libraries remain subject to their respective
licenses.