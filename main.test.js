"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Module } = require("node:module");

class MockAdapter extends EventEmitter {
    constructor() {
        super();

        this.config = {};

        for (const key of [
            "bezug", "einspeisung",
            "momentanleistungP", "momentanleistungN",
            "wirkleistungGesamt",
            "spannungL1", "spannungL2", "spannungL3",
            "stromL1", "stromL2", "stromL3",
            "leistungsfaktor"
        ]) {
            this.config[key] = true;
        }

        for (const direction of ["bezug", "einspeisung"]) {
            for (const period of [
                "Heute", "Gestern", "Monat",
                "Vormonat", "Jahr", "Vorjahr"
            ]) {
                this.config[direction + period] = true;
            }
        }

        this.config.evnKey = "0123456789abcdef0123456789abcdef";
        this.config.port = "/dev/nonexistent_test";

        this.log = {
            info() {},
            warn() {},
            debug() {},
            error() {}
        };

        this.states = {};
        this.objects = {};
    }

    async setObjectNotExistsAsync(id, obj) {
        this.objects[id] ??= obj;
    }

    async getObjectAsync(id) {
        return this.objects[id] || null;
    }

    async extendObjectAsync(id, patch) {
        Object.assign(this.objects[id].common, patch.common);
    }

    async setStateChangedAsync(id, value, ack) {
        assert.equal(ack, true);
        this.states[id] = value;
    }

    async getStateAsync(id) {
        return { val: this.states[id] };
    }

    setTimeout(callback, delay) {
        return setTimeout(callback, delay);
    }

    clearTimeout(timer) {
        clearTimeout(timer);
    }
}

// Replace adapter-core only while loading the adapter under test.
const corePath = require.resolve("@iobroker/adapter-core");
const originalCore = require.cache[corePath];

const mainPath = require.resolve("./main");
const originalMain = require.cache[mainPath];

/** @type {typeof import("./main")} */
let createAdapterFactory;

try {
    const mockedCore = new Module(corePath, module);
    mockedCore.filename = corePath;
    mockedCore.loaded = true;
    mockedCore.exports = { Adapter: MockAdapter };
    require.cache[corePath] = mockedCore;

    delete require.cache[mainPath];
    createAdapterFactory = require("./main");
} finally {
    if (originalCore) {
        require.cache[corePath] = originalCore;
    } else {
        delete require.cache[corePath];
    }

    if (originalMain) {
        require.cache[mainPath] = originalMain;
    } else {
        delete require.cache[mainPath];
    }
}

/** @returns {ReturnType<typeof import("./main")> & MockAdapter} */
function createAdapter() {
    const adapter = createAdapterFactory();

    if (!(adapter instanceof MockAdapter)) {
        throw new Error("Expected mocked adapter.");
    }

    return adapter;
}

const counter = "Energiezaehler.Bezug.";
const storage = "Intern.Referenzwerte";

function readings(Bezug, Einspeisung) {
    return {
        Bezug,
        Einspeisung,
        MomentanleistungP: 100,
        MomentanleistungN: 0,
        WirkleistungGesamt: 100,
        SpannungL1: 230,
        SpannungL2: 231,
        SpannungL3: 232,
        StromL1: 1,
        StromL2: 2,
        StromL3: 3,
        Leistungsfaktor: 0.9
    };
}

async function send(adapter, values, timestamp) {
    await adapter.processMessage(
        JSON.stringify({ type: "data", values }),
        new Date(timestamp).getTime()
    );
}

async function restoredAdapter() {
    const first = createAdapter();

    await send(
        first, readings(1000, 2000),
        "2026-12-31T23:59:50+01:00"
    );

    await send(
        first, readings(1000.010, 2000.020),
        "2026-12-31T23:59:55+01:00"
    );

    const next = createAdapter();
    next.restoreCounters(first.states[storage]);

    return next;
}

async function newYearAdapter() {
    const adapter = await restoredAdapter();

    await send(
        adapter, readings(1000.013, 2000.023),
        "2027-01-01T00:00:00+01:00"
    );

    return adapter;
}

describe("Netz Niederösterreich Smart Meter", () => {

    it("preserves custom object settings during migration", async () => {
        const adapter = createAdapter();

        adapter.objects["Messwerte.Bezug"] = {
            type: "state",
            common: {
                role: "value.power.consumption",
                name: "Custom name",
                custom: { test: { enabled: true } }
            }
        };

        await adapter.createObjects();

        const common = adapter.objects["Messwerte.Bezug"].common;

        assert.equal(common.role, "value.energy.consumed");
        assert.equal(common.name, "Custom name");
        assert.deepEqual(common.custom, { test: { enabled: true } });
    });

    it("restores counters and handles day, month and year rollover", async () => {
        const adapter = await newYearAdapter();

        assert.equal(adapter.states[counter + "Heute"], 0.003);
        assert.equal(adapter.states[counter + "Gestern"], 0.010);
        assert.equal(adapter.states[counter + "Monat"], 0.003);
        assert.equal(adapter.states[counter + "Vormonat"], 0.010);
        assert.equal(adapter.states[counter + "Jahr"], 0.003);
        assert.equal(adapter.states[counter + "Vorjahr"], 0.010);

        assert.equal(adapter.states[counter + "Heute_Vollstaendig"], true);
        assert.equal(adapter.states[counter + "Gestern_Vollstaendig"], false);

        assert.equal(adapter.states["Energiezaehler.Einspeisung.Gestern"], 0.020);
        assert.equal(adapter.states["info.connection"], true);
    });

    it("keeps references while a counter is disabled", async () => {
        const adapter = await newYearAdapter();

        adapter.config.bezugHeute = false;

        await send(
            adapter, readings(1000.020, 2000.027),
            "2027-01-01T00:00:10+01:00"
        );

        assert.equal(adapter.states[counter + "Heute"], 0.003);

        adapter.config.bezugHeute = true;

        await send(
            adapter, readings(1000.025, 2000.030),
            "2027-01-01T00:00:15+01:00"
        );

        assert.equal(adapter.states[counter + "Heute"], 0.015);
    });

    it("marks counters incomplete after a data gap", async () => {
        const adapter = await newYearAdapter();

        await send(
            adapter, readings(1002, 2002),
            "2027-01-03T08:00:00+01:00"
        );

        assert.equal(adapter.states[counter + "Heute"], 0);
        assert.equal(adapter.states[counter + "Gestern"], null);
        assert.equal(adapter.states[counter + "Heute_Vollstaendig"], false);
        assert.equal(adapter.states[counter + "Monat"], 1.99);
    });

    it("handles a meter reset and rejects backward clock changes", async () => {
        const adapter = await restoredAdapter();

        await send(
            adapter, readings(0.002, 0.004),
            "2027-01-01T00:00:00+01:00"
        );

        assert.equal(adapter.states[counter + "Heute"], 0);
        assert.equal(adapter.states[counter + "Jahr_Vollstaendig"], false);
        assert.equal(adapter.states[counter + "Gestern"], 0.010);

        const saved = adapter.states[storage];

        await send(
            adapter, readings(0.001, 0.002),
            "2026-12-31T23:59:59+01:00"
        );

        assert.equal(adapter.states[storage], saved);
    });

    it("rejects incomplete or negative meter readings", async () => {
        const adapter = createAdapter();
        const timestamp = "2027-01-01T00:00:00+01:00";

        await assert.rejects(
            send(adapter, { Bezug: 1000 }, timestamp),
            /Invalid smart meter value/
        );

        await assert.rejects(
            send(adapter, readings(-1, 2000), timestamp),
            /Invalid negative energy/
        );

        assert.equal(adapter.states[storage], undefined);
    });

    it("creates and publishes separately enabled peak power objects", async () => {
        const adapter = createAdapter();
        adapter.config.bezugSpitzenleistung = true;
        await adapter.createObjects();

        assert.equal(adapter.objects["Spitzenleistung"].type, "folder");
        const prefix = "Spitzenleistung.Bezug.";
        assert.equal(adapter.objects[prefix + "Monat"].common.unit, "kW");
        assert.equal(adapter.objects[prefix + "Monat"].common.write, false);
        assert.equal(adapter.objects["Spitzenleistung.Einspeisung.Monat"], undefined);

        const start = Date.parse("2027-01-01T00:00:00+01:00");
        for (let elapsed = 0; elapsed <= 900000; elapsed += 5000) {
            const meterTimestamp = new Date(start + elapsed).toISOString();
            await adapter.processMessage(JSON.stringify({
                type: "data",
                meterTimestamp,
                values: readings(1000 + (4 * elapsed) / 3600000, 2000 + (2 * elapsed) / 3600000),
            }), start + elapsed + 2000);
        }

        assert.equal(adapter.states[prefix + "Monat"], 4);
        assert.equal(adapter.states[prefix + "Monat_Zeitpunkt"], start);
        assert.equal(adapter.states[prefix + "Monat_Vollstaendig"], true);
        assert.equal(adapter.states[prefix + "ViertelstundeLetzte"], 4);
        assert.equal(adapter.states["Spitzenleistung.Einspeisung.Monat"], undefined);
        assert.equal(adapter.states["Spitzenleistung.Zeitquelle"], "meter");
        assert.equal(adapter.states["info.lastUpdate"], start + 902000);

        const next = createAdapter();
        next.config.bezugSpitzenleistung = true;
        next.config.einspeisungSpitzenleistung = true;
        next.restorePeaks(adapter.states["Intern.Spitzenleistung"]);
        await next.processMessage(JSON.stringify({
            type: "data",
            meterTimestamp: new Date(start + 905000).toISOString(),
            values: readings(1001.005, 2000.505),
        }), start + 907000);

        assert.equal(next.states[prefix + "Monat"], 4);
        assert.equal(next.states["Spitzenleistung.Einspeisung.Monat"], 2);
        assert.equal(next.states[prefix + "ViertelstundeAktuell"], 3.6);
    });

    it("leaves peak states disabled by default and safely falls back to the host clock", async () => {
        const adapter = createAdapter();
        await adapter.createObjects();
        await send(adapter, readings(1000, 2000), "2027-01-01T00:00:00+01:00");
        assert.equal(adapter.states["Intern.Spitzenleistung"], undefined);
        assert.equal(adapter.objects["Spitzenleistung"], undefined);

        adapter.config.einspeisungSpitzenleistung = true;
        const start = Date.parse("2027-01-01T00:00:00+01:00");
        await adapter.processMessage(JSON.stringify({
            type: "data",
            meterTimestamp: "2020-01-01T00:00:00Z",
            values: readings(1000, 2000),
        }), start);
        assert.equal(adapter.states["Spitzenleistung.Zeitquelle"], "host");
        await send(adapter, readings(1000, 2000.005), "2027-01-01T00:00:05+01:00");
        assert.equal(adapter.states["Spitzenleistung.Einspeisung.ViertelstundeAktuell"], 3.6);
    });

    it("redacts the decryption key and disconnects on shutdown", async () => {
        const adapter = await newYearAdapter();

        await adapter.reportError("Test " + adapter.config.evnKey);

        assert.equal(
            adapter.states["info.lastError"],
            "Test [redacted]"
        );

        await new Promise(resolve => adapter.onUnload(() => resolve(undefined)));

        assert.equal(adapter.states["info.connection"], false);
    });
});