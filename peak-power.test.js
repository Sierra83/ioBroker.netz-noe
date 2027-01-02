"use strict";

const assert = require("node:assert/strict");
const { updatePeak, currentAverage, isPeakRecord } = require("./lib/peak-power");

const QUARTER = 15 * 60 * 1000;
const time = value => new Date(value).getTime();

/**
 * Feed an uninterrupted sequence at five-second intervals.
 *
 * @param {import("./lib/peak-power").PeakRecord | undefined} record - Initial record.
 * @param {number} from - Starting sample time.
 * @param {number} to - Ending sample time.
 * @param {number} energy - Reading at the first sample.
 * @param {number} power - Constant power in kW.
 * @param {import("./lib/peak-power").TimeSource} [source] - Timestamp source.
 * @returns {import("./lib/peak-power").PeakRecord} Updated record.
 */
function samples(record, from, to, energy, power, source = "meter") {
    let next = updatePeak(record, energy, from, source);
    for (let timestamp = from + 5000; timestamp <= to; timestamp += 5000) {
        next = updatePeak(next, energy + (power * (timestamp - from)) / 3600000, timestamp, source);
    }
    return next;
}

describe("Quarter-hour peak power", () => {
    it("interpolates both off-grid boundaries and tracks the average so far", () => {
        const boundary = time("2027-01-02T10:00:00+01:00");
        const record = samples(undefined, boundary - 2000, boundary + QUARTER + 3000, 1000, 3.6);
        assert.equal(record.lastQuarter, 3.6);
        assert.equal(record.month.maximum, 3.6);
        assert.equal(record.month.timestamp, boundary);
        assert.equal(currentAverage(record), 3.6);
        assert.equal(record.month.complete, false);
        assert.equal(isPeakRecord(record), true);
    });

    it("retains the highest completed average and does not count the running quarter", () => {
        const start = time("2027-01-01T00:00:00+01:00");
        let record = samples(undefined, start, start + QUARTER, 2000, 4);
        assert.equal(record.month.maximum, 4);
        assert.equal(record.month.complete, true);
        assert.equal(currentAverage(record), null);

        record = samples(record, start + QUARTER, start + 2 * QUARTER, 2001, 2);
        assert.equal(record.lastQuarter, 2);
        assert.equal(record.month.maximum, 4);
        assert.equal(record.month.timestamp, start);

        record = samples(record, start + 2 * QUARTER, start + 2 * QUARTER + 5000, 2001.5, 6);
        assert.equal(currentAverage(record), 6);
        assert.equal(record.month.maximum, 4);
    });

    it("restores the boundary and assigns the last quarter to the old calendar month", () => {
        const start = time("2026-12-31T23:45:00+01:00");
        const record = samples(undefined, start, start + QUARTER - 5000, 1000, 4);
        const restored = JSON.parse(JSON.stringify(record));
        assert.equal(isPeakRecord(restored), true);

        const next = updatePeak(restored, 1001, start + QUARTER, "meter");
        assert.equal(next.previous?.key, "2026-12");
        assert.equal(next.previous?.maximum, 4);
        assert.equal(next.previous?.timestamp, start);
        assert.equal(next.previous?.complete, false);
        assert.equal(next.month.key, "2027-01");
        assert.equal(next.month.maximum, null);
        assert.equal(next.month.complete, true);
        assert.equal(next.lastQuarter, 4);
    });

    it("does not turn a gap into a fictitious peak", () => {
        const start = time("2027-01-01T00:00:00+01:00");
        let record = samples(undefined, start, start + QUARTER, 100, 4);
        record = updatePeak(record, 300, start + 4 * QUARTER + 5000, "meter");
        assert.equal(record.lastQuarter, null);
        assert.equal(record.month.maximum, 4);
        assert.equal(record.month.complete, false);
        assert.equal(currentAverage(record), null);
        record = samples(record, start + 4 * QUARTER + 5000, start + 6 * QUARTER, 300, 2);
        assert.equal(record.lastQuarter, 2);
        assert.equal(record.month.maximum, 4);
    });

    it("keeps an adjacent month's partial peak but never labels a skipped month complete", () => {
        const start = time("2027-01-01T00:00:00+01:00");
        const record = samples(undefined, start, start + QUARTER, 0, 4);
        const feb = updatePeak(record, 200, time("2027-02-01T00:00:00+01:00"), "meter");
        assert.equal(feb.previous?.maximum, 4);
        assert.equal(feb.previous?.complete, false);
        assert.equal(feb.month.complete, true);
        const april = updatePeak(feb, 300, time("2027-04-01T00:00:03+02:00"), "meter");
        assert.equal(april.previous, null);
        assert.equal(april.month.complete, false);
    });

    it("invalidates partial quarters on resets, clock changes and backwards samples", () => {
        const start = time("2027-01-01T00:00:00+01:00");
        let record = samples(undefined, start, start + QUARTER, 100, 4);
        record = updatePeak(record, 0, start + QUARTER + 5000, "meter");
        assert.equal(currentAverage(record), null);
        assert.equal(record.month.complete, false);
        assert.equal(record.month.maximum, 4);

        record = samples(record, start + QUARTER + 5000, start + 2 * QUARTER, 0, 2);
        assert.equal(record.lastQuarter, null);
        record = updatePeak(record, record.lastTotal + 0.001, start + 2 * QUARTER + 5000, "host");
        assert.equal(currentAverage(record), null);
        const savedTime = record.lastTimestamp;
        record = updatePeak(record, record.lastTotal, savedTime - 1000, "meter");
        assert.equal(record.lastTimestamp, savedTime);
        assert.equal(record.month.maximum, 4);
        assert.equal(isPeakRecord(record), true);
    });

    it("handles skipped and repeated local hours as continuous quarters", () => {
        for (const local of ["2027-03-28T01:45:00+01:00", "2027-10-31T02:45:00+02:00"]) {
            const start = time(local);
            const record = samples(undefined, start, start + 2 * QUARTER, 500, 4);
            assert.equal(record.lastQuarter, 4);
            assert.equal(record.month.timestamp, start);
            assert.equal(record.start, start + 2 * QUARTER);
            assert.equal(isPeakRecord(record), true);
        }
    });

    it("accepts a measured zero-power quarter and rejects invalid stored references", () => {
        const start = time("2027-01-01T00:00:00+01:00");
        const record = samples(undefined, start, start + QUARTER, 500, 0);
        assert.equal(record.lastQuarter, 0);
        assert.equal(record.month.maximum, 0);
        assert.equal(isPeakRecord({ ...record, baseline: -1 }), false);
        assert.equal(isPeakRecord({ ...record, lastTimestamp: 0 }), false);
        assert.equal(isPeakRecord({ ...record, previous: record.month }), false);
        assert.equal(isPeakRecord({ ...record, month: { ...record.month, maximum: -1 } }), false);
    });
});
