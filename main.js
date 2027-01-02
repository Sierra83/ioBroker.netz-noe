"use strict";

const utils = require("@iobroker/adapter-core");
const { spawn } = require("node:child_process");
const path = require("node:path");
const readline = require("node:readline");
const fs = require("node:fs").promises;
const { updatePeak, currentAverage, isPeakRecord } = require("./lib/peak-power");

// The existing object IDs and configuration keys must remain stable.
/** @type {Array<[string, keyof ioBroker.AdapterConfig, string, string, string]>} */
const MEASUREMENTS = [
    ["Bezug", "bezug", "Grid import", "kWh", "value.energy.consumed"],
    ["Einspeisung", "einspeisung", "Grid export", "kWh", "value.energy.produced"],
    ["MomentanleistungP", "momentanleistungP", "Import power", "W", "value.power.consumed"],
    ["MomentanleistungN", "momentanleistungN", "Export power", "W", "value.power.produced"],
    ["WirkleistungGesamt", "wirkleistungGesamt", "Net active power", "W", "value.power.active"],
    ["SpannungL1", "spannungL1", "Voltage L1", "V", "value.voltage"],
    ["SpannungL2", "spannungL2", "Voltage L2", "V", "value.voltage"],
    ["SpannungL3", "spannungL3", "Voltage L3", "V", "value.voltage"],
    ["StromL1", "stromL1", "Current L1", "A", "value.current"],
    ["StromL2", "stromL2", "Current L2", "A", "value.current"],
    ["StromL3", "stromL3", "Current L3", "A", "value.current"],
    ["Leistungsfaktor", "leistungsfaktor", "Power factor", "", "value"],
];

/** @type {Array<{id: DirectionId, name: string, role: string}>} */
const DIRECTIONS = [
    { id: "Bezug", name: "Grid import", role: "value.energy.consumed" },
    { id: "Einspeisung", name: "Grid export", role: "value.energy.produced" },
];

/**
     @type {Array<{
    key: PeriodKey,
    current: string,
    previous: string,
    currentName: string,
    previousName: string,
    importCurrent: keyof ioBroker.AdapterConfig,
    importPrevious: keyof ioBroker.AdapterConfig,
    exportCurrent: keyof ioBroker.AdapterConfig,
    exportPrevious: keyof ioBroker.AdapterConfig
}>} */
const PERIODS = [
    {
        key: "day",
        current: "Heute",
        previous: "Gestern",
        currentName: "Today",
        previousName: "Yesterday",
        importCurrent: "bezugHeute",
        importPrevious: "bezugGestern",
        exportCurrent: "einspeisungHeute",
        exportPrevious: "einspeisungGestern",
    },
    {
        key: "month",
        current: "Monat",
        previous: "Vormonat",
        currentName: "Current month",
        previousName: "Previous month",
        importCurrent: "bezugMonat",
        importPrevious: "bezugVormonat",
        exportCurrent: "einspeisungMonat",
        exportPrevious: "einspeisungVormonat",
    },
    {
        key: "year",
        current: "Jahr",
        previous: "Vorjahr",
        currentName: "Current year",
        previousName: "Previous year",
        importCurrent: "bezugJahr",
        importPrevious: "bezugVorjahr",
        exportCurrent: "einspeisungJahr",
        exportPrevious: "einspeisungVorjahr",
    },
];

const PERIOD_FORMAT = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Vienna",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});

const RESTART_DELAY_MS = 5000;
const WATCHDOG_INTERVAL_MS = 5000;
const PERIOD_TRANSITION_GAP_MS = 15000;
const ERROR_LOG_INTERVAL_MS = 60000;
const MAX_METER_CLOCK_SKEW_MS = 120000;

/**
 * Calendar period used by the energy counters.
 *
 * @typedef {"day" | "month" | "year"} PeriodKey
 */

/**
 * Energy flow direction.
 *
 * @typedef {"Bezug" | "Einspeisung"} DirectionId
 */

/**
 * Stored energy counter reference.
 *
 * @typedef {object} EnergyRecord
 * @property {string} key - Current calendar period.
 * @property {number} baseline - Initial meter reading.
 * @property {number} last - Latest meter reading.
 * @property {number} lastTimestamp - Latest measurement timestamp.
 * @property {number | null} previous - Previous period consumption.
 * @property {boolean} previousComplete - Previous period completeness.
 * @property {boolean} complete - Current period completeness.
 */

/**
 * Stored references by direction and period.
 *
 * @typedef {Partial<Record<DirectionId, Partial<Record<PeriodKey, EnergyRecord>>>>} EnergyCounters
 */

/**
 * @param {unknown} value - The value to inspect or process.
 * @returns {value is Record<string, unknown>} Whether the value is a non-array object.
 */
function isRecord(value) {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} error - The error to convert into a message.
 * @returns {string} The error message as a string.
 */
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} value - The value to inspect or process.
 * @returns {value is number} Whether the value is a finite number.
 */
function isFiniteNumber(value) {
    return typeof value === "number" && Number.isFinite(value);
}

/**
 * @param {number} value - The value to inspect or process.
 * @returns {number} The energy value rounded to three decimal places.
 */
function roundEnergy(value) {
    return Math.round(value * 1000) / 1000;
}

/**
 * @param {unknown} value - The value to inspect or process.
 * @returns {value is EnergyRecord} Whether the stored energy record is valid.
 */
function isEnergyRecord(value) {
    return (
        isRecord(value) &&
        typeof value.key === "string" &&
        isFiniteNumber(value.baseline) &&
        isFiniteNumber(value.last) &&
        isFiniteNumber(value.lastTimestamp) &&
        value.baseline >= 0 &&
        value.last >= value.baseline &&
        (value.previous === null || (isFiniteNumber(value.previous) && value.previous >= 0)) &&
        typeof value.previousComplete === "boolean" &&
        typeof value.complete === "boolean"
    );
}

/**
 * @param {number} timestamp - The timestamp in milliseconds.
 * @returns {Record<PeriodKey, string>} The current day, month and year identifiers.
 */
function getPeriods(timestamp) {
    const parts = PERIOD_FORMAT.formatToParts(new Date(timestamp));
    const year = parts.find(part => part.type === "year")?.value;
    const month = parts.find(part => part.type === "month")?.value;
    const day = parts.find(part => part.type === "day")?.value;

    if (!year || !month || !day) {
        throw new Error("Cannot determine the energy counter period.");
    }

    return { day: `${year}-${month}-${day}`, month: `${year}-${month}`, year };
}

/**
 * @param {PeriodKey} period - The energy counter period.
 * @param {string} key - The identifier of the current period.
 * @returns {string} The identifier of the previous period.
 */
function previousPeriod(period, key) {
    const [year = 1970, month = 1, day = 1] = key.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    if (period === "day") {
        date.setUTCDate(date.getUTCDate() - 1);
        return date.toISOString().slice(0, 10);
    }

    if (period === "month") {
        date.setUTCMonth(date.getUTCMonth() - 1);
        return date.toISOString().slice(0, 7);
    }

    return String(year - 1);
}

class NetzNoe extends utils.Adapter {
    /**
     * @param {Partial<Omit<ioBroker.AdapterOptions, "objects" | "states">>} [options] - The ioBroker adapter options.
     */
    constructor(options = {}) {
        super({ ...options, name: "netz-noe" });

        /**
         * Active Python process.
         *
         * @type {import("node:child_process").ChildProcessWithoutNullStreams | null}
         */
        this.python = null;
        /**
         * Python output reader.
         *
         * @type {import("node:readline").Interface | null}
         */
        this.reader = null;
        /**
         * Python process shutdown.
         *
         * @type {Promise<void>}
         */
        this.pythonClosed = Promise.resolve(undefined);
        /**
         * Process restart timer.
         *
         * @type {ReturnType<NetzNoe["setTimeout"]> | undefined}
         */
        this.restartTimer = undefined;
        /**
         * Process termination timer.
         *
         * @type {ReturnType<NetzNoe["setTimeout"]> | undefined}
         */
        this.killTimer = undefined;
        /**
         * Connection watchdog.
         *
         * @type {ReturnType<NetzNoe["setInterval"]> | undefined}
         */
        this.watchdog = undefined;

        this.stopping = false;
        this.watchdogBusy = false;
        this.restartingChild = false;
        this.lastValid = 0;
        this.processStarted = 0;
        this.telegramCount = 0;
        this.errorCount = 0;
        this.restartCount = 0;
        this.lastLoggedError = "";
        this.lastErrorLogTime = 0;

        /**
         * Stored energy references.
         *
         * @type {EnergyCounters}
         */
        this.counters = {};
        /**
         * Stored quarter-hour and monthly peak references.
         *
         * @type {Partial<Record<DirectionId, import("./lib/peak-power").PeakRecord>>}
         */
        this.peakRecords = {};
        /**
         * Sequential execution queue.
         *
         * @type {Promise<void>}
         */
        this.queue = Promise.resolve();

        this.on("ready", () => {
            void this.onReady().catch(error => this.reportError(`Startup failed: ${errorMessage(error)}`));
        });
        this.on("message", obj => {
            void this.onMessage(obj).catch(error => this.reportError(`Message failed: ${errorMessage(error)}`));
        });
        this.on("unload", callback => {
            void this.onUnload(callback);
        });
    }

    /**
     * Serialize asynchronous work and handle all rejected promises.
     *
     * @param {() => Promise<void>} work - The asynchronous operation to execute.
     */
    enqueue(work) {
        this.queue = this.queue
            .then(async () => {
                if (!this.stopping) {
                    await work();
                }
            })
            .catch(error => this.reportError(errorMessage(error)));
    }

    /**
     * Remove the configured AES key from potential error messages.
     *
     * @param {string} message - The message to process.
     * @returns {string} The message with sensitive information removed.
     */
    redact(message) {
        const key = String(this.config.evnKey || "").trim();
        return /^[0-9a-f]{32}$/i.test(key) ? message.replace(new RegExp(key, "gi"), "[redacted]") : message;
    }

    /**
     * @returns {Promise<Array<{label: string, value: string}>>} The detected serial ports.
     */
    async getSerialPorts() {
        /**
         * Detected serial ports.
         *
         * @type {Set<string>}
         */
        const ports = new Set();

        for (const directory of ["/dev", "/dev/serial/by-id", "/dev/serial/by-path"]) {
            try {
                for (const entry of await fs.readdir(directory)) {
                    if (directory === "/dev" && !/^(ttyUSB|ttyACM|ttyAMA|ttyS)/.test(entry)) {
                        continue;
                    }
                    const device = path.join(directory, entry);
                    try {
                        if ((await fs.stat(device)).isCharacterDevice()) {
                            ports.add(device);
                        }
                    } catch {
                        // The device may have been disconnected while scanning.
                    }
                }
            } catch {
                // Optional device directories may not exist.
            }
        }

        if (typeof this.config.port === "string" && this.config.port) {
            ports.add(this.config.port);
        }

        return [...ports].sort((a, b) => a.localeCompare(b)).map(port => ({ label: port, value: port }));
    }

    /**
     * @param {ioBroker.Message} obj - The incoming ioBroker message.
     */
    async onMessage(obj) {
        if (!obj || !obj.callback || this.stopping) {
            return;
        }

        if (obj.command === "listSerialPorts") {
            try {
                const ports = await this.getSerialPorts();
                if (!this.stopping) {
                    this.sendTo(obj.from, obj.command, ports, obj.callback);
                }
            } catch (error) {
                this.log.warn(`Serial port detection failed: ${this.redact(errorMessage(error))}`);
                if (!this.stopping) {
                    this.sendTo(obj.from, obj.command, [], obj.callback);
                }
            }
        } else if (obj.command === "help") {
            this.sendTo(
                obj.from,
                obj.command,
                {
                    help: "Reads encrypted Netz Niederösterreich smart meter data locally via M-Bus. All meter and energy counter states are read-only. listSerialPorts takes no parameters and returns an array of {label, value} entries for the detected serial ports. help takes no parameters and returns this description.",
                    commands: [
                        { command: "help", write: false },
                        { command: "listSerialPorts", write: false },
                    ],
                },
                obj.callback,
            );
        }
    }

    /**
     * Create a read-only state without overwriting user settings.
     * Migrate outdated roles on already existing objects.
     *
     * @param {string} id - The relative object ID.
     * @param {string} name - The display name of the object.
     * @param {"number" | "boolean" | "string"} type - The data type of the state.
     * @param {string} role - The ioBroker state role.
     * @param {string} [unit] - The measurement unit.
     */
    async ensureState(id, name, type, role, unit = "") {
        await this.setObjectNotExistsAsync(id, {
            type: "state",
            common: { name, type, role, read: true, write: false, ...(unit ? { unit } : {}) },
            native: {},
        });

        const existing = await this.getObjectAsync(id);
        if (existing?.type === "state" && existing.common.role !== role) {
            await this.extendObjectAsync(id, { common: { role } });
        }
    }

    /**
     * @param {string} id - The relative object ID.
     * @param {string} name - The display name of the object.
     */
    async ensureChannel(id, name) {
        await this.setObjectNotExistsAsync(id, {
            type: "channel",
            common: { name },
            native: {},
        });
    }

    async createObjects() {
        await this.ensureChannel("Messwerte", "Smart meter measurements");
        await this.ensureChannel("Energiezaehler", "Energy counters");
        await this.ensureChannel("Intern", "Internal reference values");

        for (const [id, config, name, unit, role] of MEASUREMENTS) {
            if (this.config[config]) {
                await this.ensureState(`Messwerte.${id}`, name, "number", role, unit);
            } else {
                // Keep disabled states and their history; only migrate their roles if they already exist.
                const existing = await this.getObjectAsync(`Messwerte.${id}`);
                if (existing?.type === "state" && existing.common.role !== role) {
                    await this.extendObjectAsync(`Messwerte.${id}`, { common: { role } });
                }
            }
        }

        for (const direction of DIRECTIONS) {
            const prefix = `Energiezaehler.${direction.id}`;
            await this.ensureChannel(prefix, direction.name);

            for (const period of PERIODS) {
                const states = [
                    [
                        period.current,
                        period.currentName,
                        direction.id === "Bezug" ? period.importCurrent : period.exportCurrent,
                    ],
                    [
                        period.previous,
                        period.previousName,
                        direction.id === "Bezug" ? period.importPrevious : period.exportPrevious,
                    ],
                ];

                for (const [id, name, config] of states) {
                    if (this.config[config]) {
                        await this.ensureState(
                            `${prefix}.${id}`,
                            `${direction.name} - ${name}`,
                            "number",
                            direction.role,
                            "kWh",
                        );
                        await this.ensureState(
                            `${prefix}.${id}_Vollstaendig`,
                            `${name} complete`,
                            "boolean",
                            "indicator",
                        );
                    } else {
                        const existing = await this.getObjectAsync(`${prefix}.${id}`);
                        if (existing?.type === "state" && existing.common.role !== direction.role) {
                            await this.extendObjectAsync(`${prefix}.${id}`, { common: { role: direction.role } });
                        }
                    }
                }
            }
        }

        await this.ensureState("Intern.Referenzwerte", "Stored reference values", "string", "json");
        await this.createPeakObjects();
        await this.ensureState("info.lastUpdate", "Last valid telegram", "number", "value.time");
        await this.ensureState("info.lastError", "Last error", "string", "text");

        for (const [id, name] of [
            ["telegramCount", "Telegram count"],
            ["errorCount", "Error count"],
            ["restartCount", "Process restart count"],
        ]) {
            await this.ensureState(`info.${id}`, name, "number", "value");
            await this.setStateChangedAsync(`info.${id}`, 0, true);
        }
    }

    /**
     * Restore the unchanged on-disk JSON format used by version 0.0.2.
     *
     * @param {string} json - The stored reference values as JSON.
     */
    restoreCounters(json) {
        /**
         * Stored reference data.
         *
         * @type {unknown}
         */
        const saved = JSON.parse(json);
        if (!isRecord(saved)) {
            throw new Error("Invalid reference value structure.");
        }

        for (const direction of DIRECTIONS) {
            const values = saved[direction.id];
            if (!isRecord(values)) {
                continue;
            }

            /**
             * References for one energy direction.
             *
             * @type {Partial<Record<PeriodKey, EnergyRecord>>}
             */
            const storage = {};
            for (const period of PERIODS) {
                const record = values[period.key];
                if (isEnergyRecord(record)) {
                    storage[period.key] = record;
                } else if (record !== undefined) {
                    this.log.warn(`Ignoring invalid stored reference for ${direction.name} / ${period.key}.`);
                }
            }
            this.counters[direction.id] = storage;
        }
    }

    /**
     * @returns {boolean} Whether at least one peak direction is enabled.
     */
    peakEnabled() {
        return Boolean(this.config.bezugSpitzenleistung || this.config.einspeisungSpitzenleistung);
    }

    async createPeakObjects() {
        if (!this.peakEnabled()) {
            return;
        }

        await this.setObjectNotExistsAsync("Spitzenleistung", {
            type: "folder",
            common: { name: "Quarter-hour peak power" },
            native: {},
        });
        await this.ensureState("Spitzenleistung.Zeitquelle", "Time source (meter or host)", "string", "text");
        await this.ensureState("Intern.Spitzenleistung", "Stored peak power references", "string", "json");

        for (const direction of DIRECTIONS) {
            if (
                !(direction.id === "Bezug" ? this.config.bezugSpitzenleistung : this.config.einspeisungSpitzenleistung)
            ) {
                continue;
            }

            const prefix = `Spitzenleistung.${direction.id}`;
            const role = direction.id === "Bezug" ? "value.power.consumed" : "value.power.produced";
            await this.ensureChannel(prefix, direction.name);
            for (const [id, name] of [
                ["ViertelstundeAktuell", "Current quarter average so far"],
                ["ViertelstundeLetzte", "Last completed quarter average"],
                ["Monat", "Current month peak"],
                ["Vormonat", "Previous month peak"],
            ]) {
                await this.ensureState(`${prefix}.${id}`, `${direction.name} - ${name}`, "number", role, "kW");
                await this.ensureState(`${prefix}.${id}_Vollstaendig`, `${name} complete`, "boolean", "indicator");
            }
            for (const [id, name] of [
                ["Monat_Zeitpunkt", "Current month peak quarter start"],
                ["Vormonat_Zeitpunkt", "Previous month peak quarter start"],
            ]) {
                await this.ensureState(`${prefix}.${id}`, name, "number", "value.time");
            }
        }
    }

    /**
     * @param {string} json - Stored peak references.
     */
    restorePeaks(json) {
        /** @type {unknown} */
        const saved = JSON.parse(json);
        if (!isRecord(saved)) {
            throw new Error("Invalid peak reference structure.");
        }
        for (const direction of DIRECTIONS) {
            const record = saved[direction.id];
            if (isPeakRecord(record)) {
                this.peakRecords[direction.id] = record;
            } else if (record !== undefined) {
                this.log.warn(`Ignoring invalid stored peak reference for ${direction.name}.`);
            }
        }
    }

    async onReady() {
        await this.setStateChangedAsync("info.connection", false, true);
        await this.createObjects();

        const saved = await this.getStateAsync("Intern.Referenzwerte");
        if (typeof saved?.val === "string" && saved.val) {
            try {
                this.restoreCounters(saved.val);
            } catch (error) {
                this.log.warn(`Unable to restore reference values: ${this.redact(errorMessage(error))}`);
            }
        }

        if (this.peakEnabled()) {
            const savedPeaks = await this.getStateAsync("Intern.Spitzenleistung");
            if (typeof savedPeaks?.val === "string" && savedPeaks.val) {
                try {
                    this.restorePeaks(savedPeaks.val);
                } catch (error) {
                    this.log.warn(`Unable to restore peak references: ${this.redact(errorMessage(error))}`);
                }
            }
        }

        if (this.stopping) {
            return;
        }
        if (!/^[0-9a-f]{32}$/i.test(String(this.config.evnKey || "").trim())) {
            await this.reportError("No valid EVN decryption key configured. Enter a 32-character hexadecimal key.");
            return;
        }
        if (!String(this.config.port || "").trim()) {
            await this.reportError("No serial port configured. Select or enter a serial device path.");
            return;
        }

        this.startPython();
        this.watchdog = this.setInterval(() => {
            if (!this.stopping && !this.watchdogBusy) {
                this.watchdogBusy = true;
                void this.runWatchdog()
                    .catch(error => this.reportError(errorMessage(error)))
                    .finally(() => {
                        this.watchdogBusy = false;
                    });
            }
        }, WATCHDOG_INTERVAL_MS);
    }

    /**
     * @returns {number} The configured timeout in milliseconds.
     */
    getTimeoutMs() {
        const timeout = Number(this.config.timeout);
        return (Number.isFinite(timeout) ? Math.min(300, Math.max(10, timeout)) : 30) * 1000;
    }

    async runWatchdog() {
        if (!this.python || this.stopping) {
            return;
        }

        const timeout = this.getTimeoutMs();
        const elapsed = Date.now() - Math.max(this.lastValid, this.processStarted);

        if (elapsed > timeout) {
            await this.setStateChangedAsync("info.connection", false, true);
        }

        // Allow the Python process to recover on its own first.
        if (!this.stopping && elapsed > timeout * 3 && !this.restartingChild) {
            await this.reportError(
                "Smart meter process has not delivered valid data for an extended period. Restarting it.",
            );
            this.requestPythonRestart();
        }
    }

    startPython() {
        if (this.stopping || this.python) {
            return;
        }

        const executable = "/usr/bin/python3";
        const script = path.join(__dirname, "python", "smartmeter.py");
        const args = [
            "-u",
            script,
            "--port",
            String(this.config.port),
            "--baudrate",
            String(this.config.baudrate),
            "--timeout",
            String(this.getTimeoutMs() / 1000),
            "--stdin-key",
        ];

        this.log.info("Starting smart meter process.");
        this.processStarted = Date.now();

        const child = spawn(executable, args, { stdio: "pipe" });
        this.python = child;
        this.restartingChild = false;

        child.stdin.on("error", error => {
            if (!this.stopping) {
                this.log.debug(`Python input pipe closed: ${this.redact(errorMessage(error))}`);
            }
        });

        child.once("spawn", () => {
            if (!this.stopping) {
                child.stdin.end(`${String(this.config.evnKey).trim()}\n`);
            } else {
                child.stdin.end();
            }
        });

        const reader = readline.createInterface({ input: child.stdout });
        this.reader = reader;

        reader.on("line", line => {
            const receivedAt = Date.now();
            this.enqueue(async () => {
                if (this.python === child) {
                    await this.processMessage(line, receivedAt);
                }
            });
        });

        reader.on("error", error => {
            this.enqueue(() => this.reportError(`Python output error: ${errorMessage(error)}`));
        });

        child.stderr.on("data", data => {
            if (!this.stopping && this.config.debug) {
                this.log.debug(this.redact(String(data).trim()));
            }
        });

        child.on("error", error => {
            this.enqueue(() => this.reportError(`Python process error: ${errorMessage(error)}`));
        });

        this.pythonClosed = new Promise(resolve => {
            child.once("close", (code, signal) => {
                reader.close();
                if (this.reader === reader) {
                    this.reader = null;
                }
                if (this.python === child) {
                    this.python = null;
                    this.restartingChild = false;
                    if (this.killTimer !== undefined) {
                        this.clearTimeout(this.killTimer);
                        this.killTimer = undefined;
                    }
                }
                resolve();

                if (this.stopping) {
                    return;
                }

                this.enqueue(async () => {
                    await this.setStateChangedAsync("info.connection", false, true);
                    await this.reportError(`Python process exited (code: ${code}, signal: ${signal}).`);
                });

                this.schedulePythonRestart();
            });
        });
    }

    schedulePythonRestart() {
        if (this.stopping || this.restartTimer !== undefined) {
            return;
        }

        this.restartTimer = this.setTimeout(() => {
            this.restartTimer = undefined;
            this.enqueue(async () => {
                this.restartCount++;
                await this.setStateChangedAsync("info.restartCount", this.restartCount, true);
                this.startPython();
            });
        }, RESTART_DELAY_MS);
    }

    requestPythonRestart() {
        const child = this.python;
        if (!child || this.stopping || this.restartingChild) {
            return;
        }

        this.restartingChild = true;
        child.kill("SIGTERM");

        this.killTimer = this.setTimeout(() => {
            this.killTimer = undefined;
            if (this.python === child && !this.stopping) {
                child.kill("SIGKILL");
            }
        }, 2000);
    }

    /**
     * @param {string} line - A line received from the Python process.
     * @param {number} receivedAt - The time the telegram was received.
     */
    async processMessage(line, receivedAt = Date.now()) {
        if (this.stopping) {
            return;
        }

        /**
         * Incoming Python message.
         *
         * @type {unknown}
         */
        const message = JSON.parse(line);
        if (!isRecord(message)) {
            throw new Error("Invalid Python message.");
        }

        if (message.type === "status") {
            if (message.connected === false) {
                await this.setStateChangedAsync("info.connection", false, true);
            }
            if (typeof message.error === "string" && message.error) {
                await this.reportError(message.error);
            }
            return;
        }

        if (message.type !== "data") {
            return;
        }

        const raw = message.values;
        if (!isRecord(raw)) {
            throw new Error("Missing smart meter values.");
        }

        /**
         * Validated meter readings.
         *
         * @type {Record<string, number>}
         */
        const values = {};
        for (const [id] of MEASUREMENTS) {
            const value = raw[id];
            if (!isFiniteNumber(value)) {
                throw new Error(`Invalid smart meter value: ${id}.`);
            }
            values[id] = value;
        }

        if (
            !isFiniteNumber(values.Bezug) ||
            !isFiniteNumber(values.Einspeisung) ||
            values.Bezug < 0 ||
            values.Einspeisung < 0
        ) {
            throw new Error("Invalid negative energy meter reading.");
        }

        this.lastValid = receivedAt;
        this.telegramCount++;
        this.lastLoggedError = "";

        await this.setStateChangedAsync("info.lastUpdate", receivedAt, true);
        await this.setStateChangedAsync("info.telegramCount", this.telegramCount, true);

        for (const [id, config] of MEASUREMENTS) {
            if (this.stopping) {
                return;
            }
            const value = values[id];
            if (this.config[config] && isFiniteNumber(value)) {
                await this.setStateChangedAsync(`Messwerte.${id}`, value, true);
            }
        }

        await this.updateEnergyCounters(values, receivedAt);
        if (this.peakEnabled() && !this.stopping) {
            const meterTime = typeof message.meterTimestamp === "string" ? Date.parse(message.meterTimestamp) : NaN;
            const useMeterTime =
                Number.isFinite(meterTime) && Math.abs(meterTime - receivedAt) <= MAX_METER_CLOCK_SKEW_MS;
            await this.updatePeakCounters(
                values,
                useMeterTime ? meterTime : receivedAt,
                useMeterTime ? "meter" : "host",
            );
        }
        if (!this.stopping) {
            await this.setStateChangedAsync("info.connection", true, true);
        }
    }

    /**
     * @param {Record<string, number>} values - The decoded smart meter measurements.
     * @param {number} timestamp - The timestamp in milliseconds.
     */
    async updateEnergyCounters(values, timestamp) {
        const periods = getPeriods(timestamp);
        /**
         * Energy counter updates.
         *
         * @type {Array<[string, ioBroker.StateValue]>}
         */
        const outputs = [];

        for (const direction of DIRECTIONS) {
            const total = values[direction.id];
            if (!isFiniteNumber(total)) {
                continue;
            }

            const storage = this.counters[direction.id] ?? (this.counters[direction.id] = {});

            for (const period of PERIODS) {
                const key = periods[period.key];
                let record = storage[period.key];

                if (!record) {
                    record = {
                        key,
                        baseline: total,
                        last: total,
                        lastTimestamp: timestamp,
                        previous: null,
                        previousComplete: false,
                        complete: false,
                    };
                    storage[period.key] = record;
                }

                // Do not move a stored reference backwards if the system clock changes.
                if (timestamp < record.lastTimestamp || key < record.key) {
                    continue;
                }

                const meterReset = total < record.last;

                if (record.key !== key) {
                    const adjacent = record.key === previousPeriod(period.key, key);
                    const shortGap = timestamp - record.lastTimestamp <= PERIOD_TRANSITION_GAP_MS;
                    const validTransition = adjacent && shortGap && !meterReset;

                    record.previous = adjacent ? roundEnergy(record.last - record.baseline) : null;
                    record.previousComplete = validTransition && record.complete;
                    record.baseline = validTransition ? record.last : total;
                    record.key = key;
                    record.complete = validTransition;
                } else if (meterReset) {
                    record.baseline = total;
                    record.complete = false;
                }

                if (meterReset) {
                    this.log.warn(
                        `${direction.name}: meter reading decreased; ${period.key} counter marked incomplete.`,
                    );
                }

                record.last = total;
                record.lastTimestamp = timestamp;

                const prefix = `Energiezaehler.${direction.id}`;
                const currentConfig = direction.id === "Bezug" ? period.importCurrent : period.exportCurrent;
                const previousConfig = direction.id === "Bezug" ? period.importPrevious : period.exportPrevious;

                if (this.config[currentConfig]) {
                    outputs.push([`${prefix}.${period.current}`, roundEnergy(total - record.baseline)]);
                    outputs.push([`${prefix}.${period.current}_Vollstaendig`, record.complete]);
                }

                if (this.config[previousConfig]) {
                    outputs.push([`${prefix}.${period.previous}`, record.previous]);
                    outputs.push([`${prefix}.${period.previous}_Vollstaendig`, record.previousComplete]);
                }
            }
        }

        // The data-point ID and stored JSON format are compatible with version 0.0.2.
        if (!this.stopping) {
            await this.setStateChangedAsync("Intern.Referenzwerte", JSON.stringify(this.counters), true);
        }

        for (const [id, value] of outputs) {
            if (this.stopping) {
                return;
            }
            await this.setStateChangedAsync(id, value, true);
        }
    }

    /**
     * @param {Record<string, number>} values - Cumulative energy readings.
     * @param {number} timestamp - Sample timestamp in milliseconds.
     * @param {import("./lib/peak-power").TimeSource} source - Timestamp source.
     */
    async updatePeakCounters(values, timestamp, source) {
        /** @type {Array<[string, ioBroker.StateValue]>} */
        const outputs = [];

        for (const direction of DIRECTIONS) {
            const record = updatePeak(this.peakRecords[direction.id], values[direction.id], timestamp, source);
            this.peakRecords[direction.id] = record;

            // Track both directions while at least one is enabled, so toggling
            // an output does not silently discard its existing references.
            if (
                !(direction.id === "Bezug" ? this.config.bezugSpitzenleistung : this.config.einspeisungSpitzenleistung)
            ) {
                continue;
            }

            const prefix = `Spitzenleistung.${direction.id}`;
            const current = currentAverage(record);
            outputs.push(
                [`${prefix}.ViertelstundeAktuell`, current],
                [`${prefix}.ViertelstundeAktuell_Vollstaendig`, current !== null],
                [`${prefix}.ViertelstundeLetzte`, record.lastQuarter],
                [`${prefix}.ViertelstundeLetzte_Vollstaendig`, record.lastQuarter !== null],
                [`${prefix}.Monat`, record.month.maximum],
                [`${prefix}.Monat_Zeitpunkt`, record.month.timestamp],
                [`${prefix}.Monat_Vollstaendig`, record.month.complete],
                [`${prefix}.Vormonat`, record.previous?.maximum ?? null],
                [`${prefix}.Vormonat_Zeitpunkt`, record.previous?.timestamp ?? null],
                [`${prefix}.Vormonat_Vollstaendig`, record.previous?.complete ?? false],
            );
        }

        if (!this.stopping) {
            await this.setStateChangedAsync("Intern.Spitzenleistung", JSON.stringify(this.peakRecords), true);
            await this.setStateChangedAsync("Spitzenleistung.Zeitquelle", source, true);
        }
        for (const [id, value] of outputs) {
            if (this.stopping) {
                return;
            }
            await this.setStateChangedAsync(id, value, true);
        }
    }

    /**
     * @param {string} message - The message to process.
     */
    async reportError(message) {
        if (this.stopping) {
            return;
        }

        const safeMessage = this.redact(message);
        const now = Date.now();
        this.errorCount++;

        if (safeMessage !== this.lastLoggedError || now - this.lastErrorLogTime > ERROR_LOG_INTERVAL_MS) {
            this.log.warn(safeMessage);
            this.lastLoggedError = safeMessage;
            this.lastErrorLogTime = now;
        }

        try {
            await this.setStateChangedAsync("info.lastError", safeMessage, true);
            await this.setStateChangedAsync("info.errorCount", this.errorCount, true);
        } catch (error) {
            this.log.debug(`Unable to update diagnostic states: ${this.redact(errorMessage(error))}`);
        }
    }

    /**
     * @param {Promise<void>} task - The asynchronous operation to wait for.
     * @param {number} timeout - The timeout in milliseconds.
     */
    async waitBounded(task, timeout) {
        /**
         * Bounded wait timer.
         *
         * @type {ReturnType<NetzNoe["setTimeout"]> | undefined}
         */
        let timer;
        try {
            await Promise.race([
                task,
                new Promise(resolve => {
                    timer = this.setTimeout(() => resolve(undefined), timeout);
                }),
            ]);
        } finally {
            if (timer !== undefined) {
                this.clearTimeout(timer);
            }
        }
    }

    /**
     * @param {() => void} callback - The callback to complete adapter shutdown.
     */
    async onUnload(callback) {
        this.stopping = true;

        try {
            if (this.restartTimer !== undefined) {
                this.clearTimeout(this.restartTimer);
                this.restartTimer = undefined;
            }
            if (this.watchdog !== undefined) {
                this.clearInterval(this.watchdog);
                this.watchdog = undefined;
            }
            if (this.killTimer !== undefined) {
                this.clearTimeout(this.killTimer);
                this.killTimer = undefined;
            }

            const child = this.python;
            this.reader?.close();
            this.reader = null;

            if (child) {
                child.kill("SIGTERM");
                await this.waitBounded(this.pythonClosed, 1000);
                if (this.python === child) {
                    child.kill("SIGKILL");
                    await this.waitBounded(this.pythonClosed, 300);
                }
            }

            await this.waitBounded(this.queue, 500);
            await this.setStateChangedAsync("info.connection", false, true);
        } catch (error) {
            this.log.debug(`Shutdown cleanup: ${this.redact(errorMessage(error))}`);
        } finally {
            callback();
        }
    }
}

if (require.main !== module) {
    /** @param {Partial<Omit<ioBroker.AdapterOptions, "objects" | "states">>} [options] - The ioBroker adapter options. */
    module.exports = options => new NetzNoe(options);
} else {
    new NetzNoe();
}
