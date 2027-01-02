"use strict";

const QUARTER_MS = 15 * 60 * 1000;
const MAX_GAP_MS = 15000;
const MONTH_FORMAT = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
});

/** @typedef {"meter" | "host"} TimeSource */

/**
 * Peak of the completed quarters in a calendar month.
 *
 * @typedef {object} MonthPeak
 * @property {string} key - Calendar month.
 * @property {number | null} maximum - Highest valid average in kW.
 * @property {number | null} timestamp - Start of the highest quarter, in milliseconds.
 * @property {boolean} complete - No missing quarters so far.
 */

/**
 * Persisted peak calculation for a single energy direction.
 *
 * @typedef {object} PeakRecord
 * @property {number} lastTimestamp - Last accepted sample time in milliseconds.
 * @property {number} lastTotal - Last cumulative meter reading in kWh.
 * @property {TimeSource} source - Clock used for the last sample.
 * @property {number} start - Start of the active quarter in milliseconds.
 * @property {number | null} baseline - Estimated energy at the active quarter boundary.
 * @property {number | null} lastQuarter - Average power in the immediately preceding quarter.
 * @property {MonthPeak} month - Current month.
 * @property {MonthPeak | null} previous - Previous calendar month, if observed.
 */

/**
 * @param {number} timestamp - Unix timestamp in milliseconds.
 * @returns {string} Calendar month in Austria.
 */
function monthOf(timestamp) {
    const parts = MONTH_FORMAT.formatToParts(new Date(timestamp));
    return `${parts.find(part => part.type === "year")?.value}-${parts.find(part => part.type === "month")?.value}`;
}

/**
 * @param {number} timestamp - Quarter start in milliseconds.
 * @returns {boolean} Whether this is the first quarter of its local calendar month.
 */
function firstQuarter(timestamp) {
    return monthOf(timestamp) !== monthOf(timestamp - QUARTER_MS);
}

/**
 * @param {string} key - Calendar month identifier.
 * @returns {string} Previous calendar month identifier.
 */
function previousMonth(key) {
    const [year = 1970, month = 1] = key.split("-").map(Number);
    return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

/**
 * @param {number} start - Quarter start.
 * @param {boolean} complete - Whether measurements began at a known month boundary.
 * @returns {MonthPeak} Empty monthly peak.
 */
function newMonth(start, complete) {
    return { key: monthOf(start), maximum: null, timestamp: null, complete: complete && firstQuarter(start) };
}

/**
 * @param {number} value - Power in kW.
 * @returns {number} Power rounded to 1 W.
 */
function roundPower(value) {
    return Math.round(value * 1000) / 1000;
}

/**
 * @param {PeakRecord} record - The active quarter.
 * @param {number | null} boundary - Estimated cumulative kWh at its end.
 */
function finishQuarter(record, boundary) {
    if (record.baseline === null || boundary === null) {
        record.lastQuarter = null;
        record.month.complete = false;
        return;
    }

    const average = roundPower((boundary - record.baseline) * 4);
    record.lastQuarter = average;
    if (record.month.maximum === null || average > record.month.maximum) {
        record.month.maximum = average;
        record.month.timestamp = record.start;
    }
}

/**
 * Process a cumulative energy sample. Never interpolate across gaps longer than
 * 15 seconds, meter resets or a change of time source. Only completed, valid
 * quarters contribute to the maximum.
 *
 * @param {PeakRecord | undefined} record - Previously stored calculation.
 * @param {number} total - Cumulative meter reading in kWh.
 * @param {number} timestamp - Sample timestamp in milliseconds.
 * @param {TimeSource} source - Clock used for this sample.
 * @returns {PeakRecord} Updated calculation.
 */
function updatePeak(record, total, timestamp, source) {
    // Vienna's UTC offsets are whole hours; epoch-aligned quarters also handle
    // both occurrences of a repeated local hour during the DST transition.
    const start = Math.floor(timestamp / QUARTER_MS) * QUARTER_MS;
    if (!record) {
        return {
            lastTimestamp: timestamp,
            lastTotal: total,
            source,
            start,
            baseline: timestamp === start ? total : null,
            lastQuarter: null,
            month: newMonth(start, timestamp === start),
            previous: null,
        };
    }

    if (timestamp <= record.lastTimestamp) {
        if (timestamp !== record.lastTimestamp || total !== record.lastTotal || source !== record.source) {
            // Do not roll the calendar or cumulative reading backwards.
            record.baseline = null;
            record.month.complete = false;
        }
        return record;
    }

    const continuous =
        timestamp - record.lastTimestamp <= MAX_GAP_MS && total >= record.lastTotal && source === record.source;

    if (start !== record.start) {
        const adjacent = start === record.start + QUARTER_MS;
        const boundary =
            continuous && adjacent
                ? record.lastTotal +
                  (total - record.lastTotal) * ((start - record.lastTimestamp) / (timestamp - record.lastTimestamp))
                : null;
        finishQuarter(record, boundary);
        if (!adjacent) {
            record.lastQuarter = null;
            record.month.complete = false;
        }

        const key = monthOf(start);
        const baseline = timestamp === start ? total : boundary;
        if (record.month.key !== key) {
            // Missing any of the old month's trailing quarters makes its peak partial.
            const nextMonthBoundary = monthOf(record.start + QUARTER_MS) !== record.month.key;
            if (!nextMonthBoundary) {
                record.month.complete = false;
            }
            record.previous = record.month.key === previousMonth(key) ? record.month : null;
            record.month = newMonth(start, baseline !== null);
        }

        record.start = start;
        record.baseline = baseline;
        if (baseline === null) {
            record.month.complete = false;
        }
    } else if (!continuous) {
        record.baseline = null;
        record.month.complete = false;
    }

    record.lastTimestamp = timestamp;
    record.lastTotal = total;
    record.source = source;
    return record;
}

/**
 * @param {PeakRecord} record - The active quarter.
 * @returns {number | null} Average kW since the quarter began, or null until known.
 */
function currentAverage(record) {
    const elapsed = record.lastTimestamp - record.start;
    return record.baseline === null || elapsed <= 0
        ? null
        : roundPower(((record.lastTotal - record.baseline) * 3600000) / elapsed);
}

/**
 * @param {unknown} value - Value to validate.
 * @returns {value is Record<string, unknown>} Whether this is a record.
 */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value - Value to validate.
 * @returns {value is number} Whether this is a nonnegative finite number.
 */
function isNonnegative(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * @param {unknown} value - Value to validate.
 * @returns {value is number} Whether this is a valid timestamp.
 */
function isTimestamp(value) {
    return isNonnegative(value) && Number.isInteger(value) && value <= 8640000000000000;
}

/**
 * @param {unknown} value - Persisted monthly peak.
 * @returns {value is MonthPeak} Whether the peak is internally consistent.
 */
function isMonth(value) {
    return (
        isRecord(value) &&
        typeof value.key === "string" &&
        /^\d{4}-\d{2}$/.test(value.key) &&
        typeof value.complete === "boolean" &&
        ((value.maximum === null && value.timestamp === null) ||
            (isNonnegative(value.maximum) &&
                isTimestamp(value.timestamp) &&
                value.timestamp % QUARTER_MS === 0 &&
                monthOf(value.timestamp) === value.key))
    );
}

/**
 * @param {unknown} value - Persisted calculation.
 * @returns {value is PeakRecord} Whether it can safely be restored.
 */
function isPeakRecord(value) {
    return (
        isRecord(value) &&
        isTimestamp(value.start) &&
        value.start % QUARTER_MS === 0 &&
        isTimestamp(value.lastTimestamp) &&
        value.lastTimestamp >= value.start &&
        value.lastTimestamp - value.start < QUARTER_MS &&
        isNonnegative(value.lastTotal) &&
        (value.source === "meter" || value.source === "host") &&
        (value.baseline === null || (isNonnegative(value.baseline) && value.baseline <= value.lastTotal)) &&
        (value.lastQuarter === null || isNonnegative(value.lastQuarter)) &&
        isMonth(value.month) &&
        value.month.key === monthOf(value.start) &&
        (value.previous === null || (isMonth(value.previous) && value.previous.key === previousMonth(value.month.key)))
    );
}

module.exports = { updatePeak, currentAverage, isPeakRecord };
