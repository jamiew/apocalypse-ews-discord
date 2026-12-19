import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DB } from "./db.js";
import { pollLevelOnce } from "./level-poller.js";

const SAMPLE = (level: number) => ({
	v: 1,
	sampledAt: "2026-05-02T01:29:30+00:00",
	ready: true,
	count: 1924,
	expected: 1588.69,
	excess: 335.31,
	threshold: 330.07,
	level,
});

const ORIGINAL_FETCH = globalThis.fetch;

function mockFetch(body: unknown, ok = true) {
	globalThis.fetch = (async () =>
		new Response(JSON.stringify(body), {
			status: ok ? 200 : 500,
			statusText: ok ? "OK" : "Internal Server Error",
		})) as unknown as typeof fetch;
}

describe("pollLevelOnce", () => {
	let db: DB;

	beforeEach(() => {
		db = new DB(":memory:");
	});

	afterEach(() => {
		db.close();
		globalThis.fetch = ORIGINAL_FETCH;
	});

	it("records first observation but does NOT fire onLevelChange", async () => {
		mockFetch(SAMPLE(1));
		const seen: number[] = [];
		const change = await pollLevelOnce({
			db,
			url: "https://example.com/signal.json",
			onLevelChange: (c) => void seen.push(c.level),
		});
		expect(change).toBeNull();
		expect(seen).toEqual([]);
		expect(db.getLevelState().emergency_level).toBe(1);
	});

	it("ignores no-change polls", async () => {
		mockFetch(SAMPLE(2));
		await pollLevelOnce({
			db,
			url: "https://example.com/signal.json",
			onLevelChange: () => {},
		});
		// Second call with same level
		const seen: number[] = [];
		const change = await pollLevelOnce({
			db,
			url: "https://example.com/signal.json",
			onLevelChange: (c) => void seen.push(c.level),
		});
		expect(change).toBeNull();
		expect(seen).toEqual([]);
	});

	it("fires onLevelChange and records a level_change event when level rises", async () => {
		mockFetch(SAMPLE(2));
		await pollLevelOnce({ db, url: "url", onLevelChange: () => {} });

		mockFetch(SAMPLE(4));
		const seen: Array<{ level: number; prev: number | null }> = [];
		const change = await pollLevelOnce({
			db,
			url: "url",
			onLevelChange: (c) => void seen.push({ level: c.level, prev: c.prevLevel }),
		});

		expect(change).toEqual({
			level: 4,
			prevLevel: 2,
			count: 1924,
			expected: 1588.69,
			excess: 335.31,
			threshold: 330.07,
			asOf: "2026-05-02T01:29:30+00:00",
		});
		expect(seen).toEqual([{ level: 4, prev: 2 }]);
		expect(db.getLevelState().emergency_level).toBe(4);
		expect(db.countEvents("level_change")).toBe(1);
	});

	it("fires on a falling transition too", async () => {
		mockFetch(SAMPLE(5));
		await pollLevelOnce({ db, url: "url", onLevelChange: () => {} });

		mockFetch(SAMPLE(1));
		const seen: Array<{ level: number; prev: number | null }> = [];
		const change = await pollLevelOnce({
			db,
			url: "url",
			onLevelChange: (c) => void seen.push({ level: c.level, prev: c.prevLevel }),
		});
		expect(change?.level).toBe(1);
		expect(change?.prevLevel).toBe(5);
		expect(seen).toEqual([{ level: 1, prev: 5 }]);
	});

	it("rejects malformed signal JSON via Zod", async () => {
		mockFetch({ ...SAMPLE(5), level: "five" });
		await expect(pollLevelOnce({ db, url: "url", onLevelChange: () => {} })).rejects.toThrow();
	});

	it("ignores a reading that is not ready instead of announcing its level", async () => {
		mockFetch(SAMPLE(4));
		await pollLevelOnce({ db, url: "url", onLevelChange: () => {} });

		// Upstream reports level 1 and a null threshold until the model can judge a reading.
		mockFetch({ ...SAMPLE(1), ready: false, threshold: null });
		const seen: number[] = [];
		const change = await pollLevelOnce({
			db,
			url: "url",
			onLevelChange: (c) => void seen.push(c.level),
		});
		expect(change).toBeNull();
		expect(seen).toEqual([]);
		expect(db.getLevelState().emergency_level).toBe(4);
	});

	it.each([0, 2.5, 6, true])("rejects level %s without losing the baseline", async (level) => {
		const seen: number[] = [];
		const poll = () =>
			pollLevelOnce({ db, url: "url", onLevelChange: (c) => void seen.push(c.level) });
		mockFetch(SAMPLE(2));
		await poll();
		mockFetch({ ...SAMPLE(2), level });
		await expect(poll()).rejects.toThrow();
		expect(db.getLevelState().emergency_level).toBe(2);
		mockFetch(SAMPLE(3));
		await poll();
		expect(seen).toEqual([3]);
	});

	it("propagates non-OK HTTP responses", async () => {
		mockFetch({}, false);
		await expect(pollLevelOnce({ db, url: "url", onLevelChange: () => {} })).rejects.toThrow(
			/signal fetch/,
		);
	});
});
