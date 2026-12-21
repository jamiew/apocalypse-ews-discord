import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Snowflake } from "discord.js";
import type { LastAlert, LevelChange } from "./copy.js";
import { childLogger } from "./log.js";

const log = childLogger("db");

export type SubscriberKind = "guild_channel" | "dm";
export type SubscriberStatus = "active" | "unsubscribed";

export type EventKind =
	| "startup"
	| "shutdown"
	| "guild_create"
	| "guild_delete"
	| "guild_welcome_sent"
	| "command"
	| "subscribe"
	| "unsubscribe"
	| "dm_in"
	| "dm_out"
	| "mention_in"
	| "mention_out"
	| "alert_seen"
	| "alert_dispatch_ok"
	| "alert_dispatch_fail"
	| "level_change"
	| "reminder_ok"
	| "reminder_fail"
	| "heartbeat_ok"
	| "heartbeat_fail"
	| "heartbeat_skipped"
	| "guild_welcome_failed"
	| "subscriber_pruned"
	| "blocked_notice_ok"
	| "blocked_notice_fail"
	| "error";

export interface EventRecord {
	id: number;
	ts: string;
	kind: EventKind;
	guild_id: Snowflake | null;
	channel_id: Snowflake | null;
	user_id: Snowflake | null;
	payload: string | null;
}

export type SubscribeVia = "command" | "dm" | "mention" | "install";
// Delivery can never succeed again without the user or server acting first.
export type PruneReason = "not_in_guild" | "unknown_channel" | "unknown_user" | "no_mutual_guild";
export type DmIntent = "subscribe" | "unsubscribe" | "status" | "help" | "other";
export type MentionIntent = DmIntent;

interface AlertDispatchRssMeta {
	source: "rss";
	guid: string;
	kind: SubscriberKind;
}
interface AlertDispatchLevelMeta {
	source: "level_change";
	level: number;
	prevLevel: number | null;
	kind: SubscriberKind;
}
type AlertDispatchOkPayload = AlertDispatchRssMeta | AlertDispatchLevelMeta;
type AlertDispatchFailPayload = AlertDispatchOkPayload & { err: unknown };

/** Closed map: kind → expected payload shape. */
export interface EventPayloadByKind {
	startup: { rss: string; signal: string };
	shutdown: { signal: string };
	guild_create: {
		name: string;
		memberCount: number;
		ownerId: Snowflake;
		ownerTag: string | null;
		channelCount: number;
		preferredLocale: string | null;
		guildCreatedAt: string | null;
		botJoinedAt: string | null;
		installedById: Snowflake | null;
		installedByTag: string | null;
		features: readonly string[];
		large: boolean;
		premiumTier: number;
		description: string | null;
	};
	guild_delete: {
		name: string;
		memberCount: number | null;
		botJoinedAt: string | null;
		tenureMs: number | null;
	};
	guild_welcome_sent: undefined;
	command: { name: string; options: ReadonlyArray<{ name: string; value: unknown }> };
	subscribe: { kind: SubscriberKind; via: SubscribeVia; reactivated: boolean };
	unsubscribe: { kind: SubscriberKind; via: SubscribeVia };
	dm_in: { content: string; intent: DmIntent };
	dm_out: { content: string };
	mention_in: { content: string; stripped: string; intent: MentionIntent };
	mention_out: { content: string };
	alert_seen: {
		guid: string;
		title: string | null;
		link: string | null;
		pubDate: string | null;
	};
	alert_dispatch_ok: AlertDispatchOkPayload;
	alert_dispatch_fail: AlertDispatchFailPayload;
	level_change: LevelChange & { body: string };
	reminder_ok: { kind: SubscriberKind; subscribedAt: string };
	reminder_fail: { kind: SubscriberKind; err: unknown };
	heartbeat_ok: { kind: SubscriberKind; level: number | null };
	heartbeat_fail: { kind: SubscriberKind; level: number | null; err: unknown };
	heartbeat_skipped: { reason: "not_due" | "recent_level_change"; nextDelayMs?: number };
	guild_welcome_failed: {
		reason: "no_channel" | "missing_access" | "other";
		err?: unknown;
	};
	subscriber_pruned: { kind: SubscriberKind; reason: PruneReason; err?: unknown };
	blocked_notice_ok: { route: "channel" | "owner_dm"; noticeChannelId: Snowflake | null };
	blocked_notice_fail: { err: unknown };
	error: { op: string; command?: string; err: unknown };
}

// Adding an EventKind without extending EventPayloadByKind is a type error here.
type _AssertCovered = EventPayloadByKind[EventKind];

export type RecordEventInput = {
	[K in EventKind]: {
		kind: K;
		guildId?: Snowflake | null;
		channelId?: Snowflake | null;
		userId?: Snowflake | null;
	} & (EventPayloadByKind[K] extends undefined
		? { payload?: undefined }
		: { payload: EventPayloadByKind[K] });
}[EventKind];

export interface Subscriber {
	id: number;
	kind: SubscriberKind;
	discord_id: Snowflake;
	guild_id: Snowflake | null;
	status: SubscriberStatus;
	subscribed_at: string;
	last_reminded: string | null;
}

export function subscriberAddress(sub: Subscriber): {
	guildId: Snowflake | null;
	channelId: Snowflake | null;
	userId: Snowflake | null;
} {
	return {
		guildId: sub.guild_id,
		channelId: sub.kind === "guild_channel" ? sub.discord_id : null,
		userId: sub.kind === "dm" ? sub.discord_id : null,
	};
}

export interface SeenAlert {
	guid: string;
	title: string | null;
	link: string | null;
	pub_date: string | null;
	ingested_at: string;
}

export interface LevelState {
	id: 1;
	emergency_level: number | null;
	as_of: string | null;
	updated_at: string;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = resolve(__dirname, "../migrations");

export class DB {
	private readonly db: Database;

	constructor(path: string) {
		if (path !== ":memory:") {
			mkdirSync(dirname(resolve(path)), { recursive: true });
		}
		this.db = new Database(path, { create: true });
		this.db.exec("PRAGMA journal_mode = WAL");
		this.db.exec("PRAGMA foreign_keys = ON");
		this.migrate();
	}

	private migrate(): void {
		// user_version holds the number of the last applied file. Databases from before it
		// was tracked start at 0 and rerun 0001-0003, which are idempotent.
		const applied = this.db.query<{ user_version: number }, []>("PRAGMA user_version").get();
		const files = readdirSync(MIGRATIONS_DIR)
			.filter((f) => f.endsWith(".sql"))
			.sort();
		for (const file of files) {
			const version = Number.parseInt(file, 10);
			if (!Number.isInteger(version) || version < 1) {
				throw new Error(`migration ${file} must start with its number, e.g. 0005_name.sql`);
			}
			if (version <= (applied?.user_version ?? 0)) continue;
			const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
			this.db.transaction(() => {
				this.db.exec(sql);
				this.db.exec(`PRAGMA user_version = ${version}`);
			})();
		}
	}

	upsertSubscribed(args: {
		kind: SubscriberKind;
		discordId: Snowflake;
		guildId: Snowflake | null;
		now: string;
	}): { created: boolean; reactivated: boolean } {
		const existing = this.findSubscriber(args.kind, args.discordId);
		if (!existing) {
			this.db
				.query(
					`INSERT INTO subscribers (kind, discord_id, guild_id, status, subscribed_at)
           VALUES (?, ?, ?, 'active', ?)`,
				)
				.run(args.kind, args.discordId, args.guildId, args.now);
			return { created: true, reactivated: false };
		}
		if (existing.status === "active") {
			return { created: false, reactivated: false };
		}
		this.db
			.query(
				`UPDATE subscribers
         SET status = 'active', subscribed_at = ?, last_reminded = NULL, guild_id = ?
         WHERE id = ?`,
			)
			.run(args.now, args.guildId, existing.id);
		return { created: false, reactivated: true };
	}

	markUnsubscribed(kind: SubscriberKind, discordId: Snowflake): boolean {
		const result = this.db
			.query(
				`UPDATE subscribers SET status = 'unsubscribed'
         WHERE kind = ? AND discord_id = ? AND status = 'active'`,
			)
			.run(kind, discordId);
		return result.changes > 0;
	}

	findSubscriber(kind: SubscriberKind, discordId: Snowflake): Subscriber | undefined {
		return (
			this.db
				.query<Subscriber, [SubscriberKind, Snowflake]>(
					`SELECT * FROM subscribers WHERE kind = ? AND discord_id = ?`,
				)
				.get(kind, discordId) ?? undefined
		);
	}

	listActive(kind?: SubscriberKind): Subscriber[] {
		if (kind) {
			return this.db
				.query<Subscriber, [SubscriberKind]>(
					`SELECT * FROM subscribers WHERE status = 'active' AND kind = ?`,
				)
				.all(kind);
		}
		return this.db.query<Subscriber, []>(`SELECT * FROM subscribers WHERE status = 'active'`).all();
	}

	// Subscribers active for ≥ 1 year and either never reminded or last reminded ≥ 1 year ago.
	selectDueForReminder(now: Date): Subscriber[] {
		const cutoff = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000).toISOString();
		return this.db
			.query<Subscriber, [string, string]>(
				`SELECT * FROM subscribers
         WHERE status = 'active'
           AND subscribed_at <= ?
           AND (last_reminded IS NULL OR last_reminded <= ?)
         ORDER BY id`,
			)
			.all(cutoff, cutoff);
	}

	stampReminded(id: number, now: string): void {
		this.db.query(`UPDATE subscribers SET last_reminded = ? WHERE id = ?`).run(now, id);
	}

	hasSeenAlert(guid: string): boolean {
		const row = this.db
			.query<{ guid: string }, [string]>(`SELECT guid FROM seen_alerts WHERE guid = ?`)
			.get(guid);
		return row != null;
	}

	recordSeenAlert(alert: Omit<SeenAlert, "ingested_at"> & { ingested_at?: string }): void {
		this.db
			.query(
				`INSERT OR IGNORE INTO seen_alerts (guid, title, link, pub_date, ingested_at)
         VALUES (?, ?, ?, ?, ?)`,
			)
			.run(
				alert.guid,
				alert.title,
				alert.link,
				alert.pub_date,
				alert.ingested_at ?? new Date().toISOString(),
			);
	}

	lastSeenAlert(): SeenAlert | undefined {
		return (
			this.db
				.query<SeenAlert, []>(`SELECT * FROM seen_alerts ORDER BY ingested_at DESC LIMIT 1`)
				.get() ?? undefined
		);
	}

	lastAlertForDisplay(): LastAlert {
		const row = this.lastSeenAlert();
		if (!row?.title) return null;
		return { title: row.title, pubDate: row.pub_date ?? "" };
	}

	/** Read the single-row level snapshot. */
	getLevelState(): LevelState {
		const row = this.db.query<LevelState, []>(`SELECT * FROM level_state WHERE id = 1`).get();
		if (!row) {
			// Defensive — migration's INSERT OR IGNORE should have populated it.
			throw new Error("level_state missing row id=1; was the migration run?");
		}
		return row;
	}

	/** Whether a level 5 announcement went out for the reading taken at `at` (any date format). */
	announcedLevelFive(at: string): boolean {
		const t = Date.parse(at);
		if (Number.isNaN(t)) return false;
		return this.db
			.query<{ as_of: string | null }, []>(
				`SELECT json_extract(payload, '$.asOf') AS as_of FROM events
				 WHERE kind = 'level_change' AND json_extract(payload, '$.level') = 5`,
			)
			.all()
			.some((row) => row.as_of != null && Date.parse(row.as_of) === t);
	}

	/** Persist the latest observed level. */
	setLevelState(args: { emergencyLevel: number; asOf: string }): void {
		this.db
			.query(
				`UPDATE level_state
				 SET emergency_level = ?, as_of = ?, updated_at = ?
				 WHERE id = 1`,
			)
			.run(args.emergencyLevel, args.asOf, new Date().toISOString());
	}

	/**
	 * Append a row to the durable event log. Failures are swallowed and logged
	 * — recording an event must never crash a request path.
	 */
	recordEvent(input: RecordEventInput): void {
		try {
			const payload = input.payload == null ? null : JSON.stringify(input.payload, errorReplacer);
			this.db
				.query(
					`INSERT INTO events (kind, guild_id, channel_id, user_id, payload)
           VALUES (?, ?, ?, ?, ?)`,
				)
				.run(
					input.kind,
					input.guildId ?? null,
					input.channelId ?? null,
					input.userId ?? null,
					payload,
				);
		} catch (err) {
			log.error("recordEvent failed", { err, kind: input.kind });
		}
	}

	/** Recent events, newest first. Useful for spot-checking from a console. */
	recentEvents(limit = 100): EventRecord[] {
		return this.db
			.query<EventRecord, [number]>(`SELECT * FROM events ORDER BY id DESC LIMIT ?`)
			.all(limit);
	}

	/** Count of events in a (kind, since) window. Useful for tests and dashboards. */
	countEvents(kind: EventKind, sinceIsoTimestamp?: string): number {
		if (sinceIsoTimestamp) {
			const row = this.db
				.query<{ n: number }, [EventKind, string]>(
					`SELECT COUNT(*) AS n FROM events WHERE kind = ? AND ts >= ?`,
				)
				.get(kind, sinceIsoTimestamp);
			return row?.n ?? 0;
		}
		const row = this.db
			.query<{ n: number }, [EventKind]>(`SELECT COUNT(*) AS n FROM events WHERE kind = ?`)
			.get(kind);
		return row?.n ?? 0;
	}

	/** Latest ts for a given event kind, or null if none recorded. */
	lastEventTs(kind: EventKind): string | null {
		const row = this.db
			.query<{ ts: string }, [EventKind]>(
				`SELECT ts FROM events WHERE kind = ? ORDER BY id DESC LIMIT 1`,
			)
			.get(kind);
		return row?.ts ?? null;
	}

	/** Latest blocked-delivery notice attempt for a subscribed channel, or null if none. */
	lastBlockedNoticeTs(channelId: Snowflake): string | null {
		const row = this.db
			.query<{ ts: string }, [Snowflake]>(
				`SELECT ts FROM events
         WHERE kind IN ('blocked_notice_ok', 'blocked_notice_fail') AND channel_id = ?
         ORDER BY id DESC LIMIT 1`,
			)
			.get(channelId);
		return row?.ts ?? null;
	}

	close(): void {
		this.db.close();
	}
}

// JSON.stringify replacer that turns Errors into something useful instead of `{}`.
function errorReplacer(_key: string, value: unknown): unknown {
	if (value instanceof Error) {
		return { name: value.name, message: value.message, stack: value.stack };
	}
	return value;
}
