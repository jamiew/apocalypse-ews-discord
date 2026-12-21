import { z } from "zod";
import { type LevelChange, levelChangePayload } from "./copy.js";
import type { DB } from "./db.js";
import { fetchTextCapped } from "./http.js";
import { childLogger } from "./log.js";

const log = childLogger("level-poller");

// Upstream's signal.json: the few numbers an alerting system needs. `ready` is false until the
// model has a forecast and a level 5 threshold for the reading; its level means nothing then.
const Signal = z.discriminatedUnion("ready", [
	z.object({ ready: z.literal(false) }).loose(),
	z
		.object({
			ready: z.literal(true),
			sampledAt: z.string(),
			level: z.number().int().min(1).max(5),
			count: z.number(),
			expected: z.number(),
			excess: z.number(),
			threshold: z.number(),
		})
		.loose(),
]);

// First observation is recorded silently — startup shouldn't blast every subscriber.
export async function pollLevelOnce(args: {
	db: DB;
	url: string;
	onLevelChange: (change: LevelChange) => Promise<void> | void;
}): Promise<LevelChange | null> {
	const signal = Signal.parse(JSON.parse(await fetchTextCapped(args.url, { label: "signal" })));
	if (!signal.ready) {
		log.debug("signal not ready — reading ignored");
		return null;
	}
	const prev = args.db.getLevelState();
	args.db.setLevelState({ emergencyLevel: signal.level, asOf: signal.sampledAt });

	if (prev.emergency_level == null) {
		log.debug("first observation — no announcement", { level: signal.level });
		return null;
	}
	if (prev.emergency_level === signal.level) return null;

	const change: LevelChange = {
		level: signal.level,
		prevLevel: prev.emergency_level,
		count: signal.count,
		expected: signal.expected,
		excess: signal.excess,
		threshold: signal.threshold,
		asOf: signal.sampledAt,
	};
	await args.onLevelChange(change);
	// Recorded once the fan-out is done: the RSS poll treats this event as proof that a level 5
	// went out, so a crash mid-fan-out leaves the RSS fallback armed.
	args.db.recordEvent({
		kind: "level_change",
		payload: { ...change, body: levelChangePayload(change) },
	});
	return change;
}
