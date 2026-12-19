import { afterEach, describe, expect, it } from "bun:test";
import { childLogger, failureStreak, type LogRecord, setLogSink } from "./log.js";

describe("failureStreak", () => {
	afterEach(() => setLogSink(undefined));

	it("raises one ERROR per outage and an INFO when it recovers", () => {
		const records: LogRecord[] = [];
		setLogSink((r) => records.push(r));
		const streak = failureStreak(childLogger("level"), "level poll");

		streak.succeeded();
		streak.failed(new Error("503"));
		streak.failed(new Error("503"));
		streak.failed(new Error("503"));
		streak.succeeded();
		streak.succeeded();
		streak.failed(new Error("timeout"));

		expect(records.map((r) => [r.level, r.message, r.context?.["failures"]])).toEqual([
			["error", "level poll error", 1],
			["debug", "level poll error", 2],
			["debug", "level poll error", 3],
			["info", "level poll recovered", 3],
			["error", "level poll error", 1],
		]);
	});
});
