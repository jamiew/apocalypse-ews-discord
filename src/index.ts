import cron from "node-cron";
import { DB } from "./db.js";
import {
	createClient,
	fanOutAlert,
	fanOutLevelChange,
	syncCommands,
	updateLevelPresence,
} from "./discord.js";
import { loadEnv } from "./env.js";
import { sendHeartbeat } from "./heartbeat.js";
import { pollLevelOnce } from "./level-poller.js";
import { childLogger, failureStreak, setLogSink } from "./log.js";
import { pollOnce } from "./poller.js";
import { sendDueReminders } from "./reminders.js";
import { OperatorWebhooks } from "./webhooks.js";

const log = childLogger("boot");
let webhooks: OperatorWebhooks | undefined;

async function main() {
	const env = loadEnv();
	webhooks = new OperatorWebhooks({
		infoUrl: env.INFO_WEBHOOK_URL,
		errorUrl: env.ERROR_WEBHOOK_URL,
		secrets: [env.DISCORD_TOKEN],
	});
	const notifications = webhooks;
	setLogSink((record) => notifications.onLog(record));
	const db = new DB(env.DATABASE_PATH);
	const deps = { db };
	const client = createClient(deps);

	await client.login(env.DISCORD_TOKEN);
	log.info("started", {
		rss: env.EWS_RSS_URL,
		signal: env.EWS_SIGNAL_URL,
		poll: env.POLL_CRON,
	});
	db.recordEvent({
		kind: "startup",
		payload: { rss: env.EWS_RSS_URL, signal: env.EWS_SIGNAL_URL },
	});
	// Deploys only restart the bot, so it brings Discord's slash commands up to date itself.
	void syncCommands({
		rest: client.rest,
		clientId: env.DISCORD_CLIENT_ID,
		guildId: env.TEST_GUILD_ID,
	});

	const pollLog = childLogger("poller");
	const levelLog = childLogger("level");
	const levelFailures = failureStreak(levelLog, "level poll");
	const rssFailures = failureStreak(pollLog, "rss poll");
	// Level first: the RSS poll skips level 5 items the level change already announced.
	// noOverlap keeps a slow fan-out from running into the next tick.
	const pollTask = cron.schedule(
		env.POLL_CRON,
		async () => {
			try {
				const change = await pollLevelOnce({
					db,
					url: env.EWS_SIGNAL_URL,
					onLevelChange: async (c) => {
						const result = await fanOutLevelChange(client, deps, c);
						levelLog[c.level >= 4 ? "warn" : "info"]("level dispatched", {
							level: c.level,
							prevLevel: c.prevLevel,
							...result,
						});
					},
				});
				if (!change) levelLog.debug("level poll: no change");
				levelFailures.succeeded();
			} catch (err) {
				levelFailures.failed(err);
			} finally {
				updateLevelPresence(client, db);
			}

			try {
				const fresh = await pollOnce({
					db,
					url: env.EWS_RSS_URL,
					onNewAlert: async (alert) => {
						const result = await fanOutAlert(client, deps, alert);
						pollLog.warn("alert dispatched", {
							guid: alert.guid,
							title: alert.title,
							link: alert.link,
							...result,
						});
					},
				});
				if (fresh.length === 0) pollLog.debug("rss poll: no new items");
				rssFailures.succeeded();
			} catch (err) {
				rssFailures.failed(err);
			}
		},
		{ noOverlap: true },
	);

	const reminderLog = childLogger("reminders");
	const reminderTask = cron.schedule(env.REMINDER_CRON, async () => {
		try {
			const result = await sendDueReminders({ db, client });
			if (result.sent || result.failed) reminderLog.debug("reminder sweep", result);
		} catch (err) {
			reminderLog.error("reminder error", { err });
		}
	});

	const heartbeatLog = childLogger("heartbeat");
	const heartbeatTask = cron.schedule(env.HEARTBEAT_CRON, async () => {
		try {
			const result = await sendHeartbeat({ db, client });
			if (result.fired) {
				heartbeatLog.debug("heartbeat dispatched", { sent: result.sent, failed: result.failed });
			} else {
				heartbeatLog.debug("heartbeat skipped", { reason: result.reason });
			}
		} catch (err) {
			heartbeatLog.error("heartbeat error", { err });
		}
	});

	const shutdown = async (signal: string) => {
		log.info("shutting down", { signal });
		db.recordEvent({ kind: "shutdown", payload: { signal } });
		await Promise.all([pollTask, reminderTask, heartbeatTask].map((t) => t.stop()));
		await client.destroy().catch(() => {});
		await notifications.close();
		setLogSink(undefined);
		db.close();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (err) => {
	childLogger("boot").error("fatal", { err });
	await webhooks?.close();
	setLogSink(undefined);
	process.exit(1);
});
