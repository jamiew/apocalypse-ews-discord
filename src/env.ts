import { z } from "zod";

const webhookUrl = z
	.string()
	.regex(
		/^https:\/\/(?:(?:canary|ptb)\.)?discord\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w.-]+$/,
		"Must be a Discord incoming webhook URL",
	)
	.or(z.literal(""))
	.optional()
	.transform((value) => value || undefined);

const schema = z.object({
	DISCORD_TOKEN: z.string().min(1, "DISCORD_TOKEN is required"),
	DISCORD_CLIENT_ID: z.string().min(1, "DISCORD_CLIENT_ID is required"),
	INFO_WEBHOOK_URL: webhookUrl,
	ERROR_WEBHOOK_URL: webhookUrl,
	// Set for instant slash-command propagation in dev; unset = global (~1h).
	TEST_GUILD_ID: z.string().optional(),
	DATABASE_PATH: z.string().default("./data/ews.db"),
	EWS_RSS_URL: z.url().default("https://ews.kylemcdonald.net/rss.xml"),
	EWS_SIGNAL_URL: z
		.url()
		.default("https://pub-49bb6a6f314c47be9b481c25e5f6ca9e.r2.dev/signal.json"),
	// Upstream publishes every 30 minutes, a few minutes after each reading. Polling every
	// 5 minutes posts within 5 minutes of publication, whenever that lands.
	POLL_CRON: z.string().default("*/5 * * * *"),
	REMINDER_CRON: z.string().default("0 13 * * *"),
	HEARTBEAT_CRON: z.string().default("0 14 * * *"),
	NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
	LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
	// Empty string disables file output.
	LOG_FILE: z.string().optional(),
});

export type Env = z.infer<typeof schema>;

export function loadEnv(): Env {
	const parsed = schema.safeParse(process.env);
	if (!parsed.success) {
		const issues = parsed.error.issues
			.map((i) => `  - ${i.path.join(".")}: ${i.message}`)
			.join("\n");
		throw new Error(`invalid environment:\n${issues}`);
	}
	return parsed.data;
}
