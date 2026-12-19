import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
	ts: string;
	level: LogLevel;
	message: string;
	context?: Record<string, unknown> | undefined;
}

let logSink: ((record: LogRecord) => void) | undefined;

export function setLogSink(sink: ((record: LogRecord) => void) | undefined): void {
	logSink = sink;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const NODE_ENV = process.env["NODE_ENV"] ?? "development";
const IS_TEST = NODE_ENV === "test";
const IS_PROD = NODE_ENV === "production";

const MIN_LEVEL: LogLevel = isLevel(process.env["LOG_LEVEL"])
	? process.env["LOG_LEVEL"]
	: IS_TEST
		? "error"
		: "info";

// LOG_FILE is opt-out: empty string disables, unset uses default.
const LOG_FILE: string | undefined = IS_TEST
	? undefined
	: process.env["LOG_FILE"] !== undefined
		? process.env["LOG_FILE"] || undefined
		: "./data/ews.log";

if (LOG_FILE) {
	try {
		mkdirSync(dirname(LOG_FILE), { recursive: true });
	} catch {
		// fall back to stdout-only
	}
}

const ANSI = {
	debug: "\x1b[90m",
	info: "\x1b[36m",
	warn: "\x1b[33m",
	error: "\x1b[31m",
	reset: "\x1b[0m",
} as const;

function isLevel(value: unknown): value is LogLevel {
	return typeof value === "string" && value in ORDER;
}

function safeStringify(value: unknown): string {
	return JSON.stringify(value, (_key, v) => {
		if (v instanceof Error) {
			return { name: v.name, message: v.message, stack: v.stack };
		}
		return v;
	});
}

function emit(level: LogLevel, message: string, context?: Record<string, unknown>): void {
	if (logSink) {
		try {
			logSink({ ts: new Date().toISOString(), level, message, context });
		} catch {
			// Notifications must not interrupt local logging.
		}
	}
	if (ORDER[level] < ORDER[MIN_LEVEL]) return;

	const ts = new Date().toISOString();
	const record = { ts, level, message, ...context };
	const json = safeStringify(record);

	if (LOG_FILE) {
		try {
			appendFileSync(LOG_FILE, `${json}\n`);
		} catch {
			// logging must never crash the process
		}
	}

	if (IS_TEST) return;

	if (IS_PROD) {
		process.stdout.write(`${json}\n`);
		return;
	}

	const ctxStr = context && Object.keys(context).length > 0 ? ` ${safeStringify(context)}` : "";
	const tag = level.toUpperCase().padEnd(5);
	process.stdout.write(`${ANSI[level]}${ts} ${tag}${ANSI.reset} ${message}${ctxStr}\n`);
}

export interface Logger {
	debug(message: string, context?: Record<string, unknown>): void;
	info(message: string, context?: Record<string, unknown>): void;
	warn(message: string, context?: Record<string, unknown>): void;
	error(message: string, context?: Record<string, unknown>): void;
	child(bindings: Record<string, unknown>): Logger;
}

function makeLogger(bindings: Record<string, unknown> = {}): Logger {
	const merge = (ctx?: Record<string, unknown>) =>
		Object.keys(bindings).length === 0 ? ctx : { ...bindings, ...(ctx ?? {}) };
	return {
		debug: (m, c) => emit("debug", m, merge(c)),
		info: (m, c) => emit("info", m, merge(c)),
		warn: (m, c) => emit("warn", m, merge(c)),
		error: (m, c) => emit("error", m, merge(c)),
		child: (extra) => makeLogger({ ...bindings, ...extra }),
	};
}

export const log: Logger = makeLogger();

export function childLogger(module: string): Logger {
	return log.child({ module });
}

/**
 * Reports a repeating job's failures once per outage: ERROR on the first, DEBUG while it keeps
 * failing, INFO once it works again. Keeps a 5-minute poll from flooding the ERROR webhook.
 */
export function failureStreak(logger: Logger, label: string) {
	let failures = 0;
	return {
		failed(err: unknown): void {
			failures++;
			logger[failures === 1 ? "error" : "debug"](`${label} error`, { err, failures });
		},
		succeeded(): void {
			if (failures > 0) logger.info(`${label} recovered`, { failures });
			failures = 0;
		},
	};
}
