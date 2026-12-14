import { afterEach, describe, expect, it } from "bun:test";
import type { REST } from "discord.js";
import { commandDefinitions, syncCommands } from "./discord.js";
import { type LogRecord, setLogSink } from "./log.js";

type JsonObject = Record<string, unknown>;
interface Registered extends JsonObject {
	name: string;
	description: string;
	options?: JsonObject[];
}

// What Discord returns for commandDefinitions: extra ids, defaults filled in,
// `required: false` and empty option lists dropped, and a different order.
function registeredShape(): Registered[] {
	return commandDefinitions
		.map((def, i): Registered => {
			const { options = [], ...command } = structuredClone(def) as unknown as Registered;
			return {
				id: `90000000000000000${i}`,
				application_id: "123",
				version: "1",
				...command,
				name_localizations: null,
				description_localizations: null,
				default_member_permissions: command["default_member_permissions"] ?? null,
				dm_permission: true,
				nsfw: false,
				contexts: (command["contexts"] as number[]).toReversed(),
				...(options.length > 0
					? {
							options: options.map(({ required, ...option }) => ({
								...option,
								...(required ? { required } : {}),
								name_localizations: null,
								description_localizations: null,
							})),
						}
					: {}),
			};
		})
		.toReversed();
}

function fakeRest(registered: unknown, opts: { getError?: Error; putError?: Error } = {}) {
	const puts: { route: string; body: unknown }[] = [];
	const gets: string[] = [];
	const rest = {
		get: async (route: string) => {
			gets.push(route);
			if (opts.getError) throw opts.getError;
			return registered;
		},
		put: async (route: string, data: { body: unknown }) => {
			if (opts.putError) throw opts.putError;
			puts.push({ route, body: data.body });
			return data.body;
		},
	} as unknown as Pick<REST, "get" | "put">;
	return { rest, puts, gets };
}

function captureLogs(): LogRecord[] {
	const records: LogRecord[] = [];
	setLogSink((record) => records.push(record));
	return records;
}

afterEach(() => setLogSink(undefined));

describe("syncCommands", () => {
	it("writes nothing when Discord already has the local commands", async () => {
		const { rest, puts, gets } = fakeRest(registeredShape());
		expect(await syncCommands({ rest, clientId: "123" })).toBe("unchanged");
		expect(gets).toEqual(["/applications/123/commands"]);
		expect(puts).toEqual([]);
	});

	it("overwrites once when a description changed", async () => {
		const registered = registeredShape();
		const status = registered.find((c) => c.name === "status");
		if (!status) throw new Error("fixture missing /status");
		status.description = "Old wording.";
		const { rest, puts } = fakeRest(registered);
		expect(await syncCommands({ rest, clientId: "123" })).toBe("updated");
		expect(puts).toEqual([{ route: "/applications/123/commands", body: commandDefinitions }]);
	});

	it("overwrites when an option changed", async () => {
		const registered = registeredShape();
		const channel = registered.find((c) => c.name === "subscribe")?.options?.[0];
		if (!channel) throw new Error("fixture missing /subscribe channel option");
		channel["required"] = true;
		const { rest, puts } = fakeRest(registered);
		expect(await syncCommands({ rest, clientId: "123" })).toBe("updated");
		expect(puts).toHaveLength(1);
	});

	it("overwrites when a command is missing or stale", async () => {
		const missing = fakeRest(registeredShape().slice(1));
		expect(await syncCommands({ rest: missing.rest, clientId: "123" })).toBe("updated");
		expect(missing.puts).toHaveLength(1);

		const stale = fakeRest([...registeredShape(), { name: "ping", description: "Old." }]);
		expect(await syncCommands({ rest: stale.rest, clientId: "123" })).toBe("updated");
		expect(stale.puts).toHaveLength(1);
	});

	it("registers everything on first run", async () => {
		const { rest, puts } = fakeRest([]);
		expect(await syncCommands({ rest, clientId: "123" })).toBe("updated");
		expect(puts).toHaveLength(1);
	});

	it("uses the guild route and ignores global-only fields for test guilds", async () => {
		const registered = registeredShape().map((c) => ({
			...c,
			integration_types: [0],
			contexts: null,
		}));
		const { rest, puts, gets } = fakeRest(registered);
		expect(await syncCommands({ rest, clientId: "123", guildId: "456" })).toBe("unchanged");
		expect(gets).toEqual(["/applications/123/guilds/456/commands"]);
		expect(puts).toEqual([]);
	});

	it("logs and resolves when Discord can't be read", async () => {
		const logs = captureLogs();
		const { rest, puts } = fakeRest([], { getError: new Error("503 Service Unavailable") });
		expect(await syncCommands({ rest, clientId: "123" })).toBe("failed");
		expect(puts).toEqual([]);
		expect(logs).toContainEqual(
			expect.objectContaining({ level: "error", message: "slash command sync failed" }),
		);
	});

	it("logs and resolves when the overwrite fails", async () => {
		const logs = captureLogs();
		const { rest } = fakeRest([], { putError: new Error("429 Too Many Requests") });
		expect(await syncCommands({ rest, clientId: "123" })).toBe("failed");
		expect(logs.filter((r) => r.level === "error")).toHaveLength(1);
	});
});
