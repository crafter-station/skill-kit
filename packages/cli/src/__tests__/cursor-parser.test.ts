import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTrackedSet, recordNewInvocations } from "../scanner";
import { parseCursorSessionFile } from "../scanner/connectors/cursor";

function writeSession(lines: object[], name = "cursor-sess.jsonl"): string {
	const dir = mkdtempSync(join(tmpdir(), "skillkit-cursor-"));
	const file = join(dir, name);
	writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
	return file;
}

function skillToolUse(skill: string) {
	return {
		role: "assistant",
		message: {
			content: [
				{
					type: "tool_use",
					name: "Skill",
					input: { skill },
				},
			],
		},
	};
}

function userCommand(name: string) {
	return {
		role: "user",
		message: {
			content: `<command-name>/${name}</command-name>`,
		},
	};
}

describe("parseCursorSessionFile", () => {
	it("extracts Skill tool_use when the skill is in knownSkills", () => {
		const file = writeSession([skillToolUse("hatch-pet")]);
		expect(parseCursorSessionFile(file)).toEqual([]);
		const out = parseCursorSessionFile(file, new Set(["hatch-pet"]));
		expect(out).toHaveLength(1);
		expect(out[0]?.skillName).toBe("hatch-pet");
		expect(out[0]?.agent).toBe("cursor");
		expect(out[0]?.sessionId).toBe("cursor:cursor-sess");
		expect(typeof out[0]?.timestamp).toBe("string");
	});

	it("returns zero invocations when there is no skill usage", () => {
		const file = writeSession([
			{
				role: "assistant",
				message: {
					content: [
						{ type: "text", text: "hi" },
						{
							type: "tool_use",
							name: "Shell",
							input: { command: "ls" },
						},
					],
				},
			},
		]);
		expect(
			parseCursorSessionFile(file, new Set(["hatch-pet", "Shell"])),
		).toEqual([]);
	});

	it("filters slash commands by knownSkills", () => {
		const file = writeSession([
			userCommand("hatch-pet"),
			userCommand("other-cmd"),
		]);
		const out = parseCursorSessionFile(file, new Set(["hatch-pet"]));
		expect(out.map((i) => i.skillName)).toEqual(["hatch-pet"]);
	});

	it("returns empty on missing file, corrupt lines, and malformed entries", () => {
		expect(parseCursorSessionFile("/nonexistent/x.jsonl")).toEqual([]);

		const dir = mkdtempSync(join(tmpdir(), "skillkit-cursor-"));
		const corrupt = join(dir, "bad.jsonl");
		writeFileSync(
			corrupt,
			[
				"{not json",
				JSON.stringify({ role: "assistant" }),
				JSON.stringify({
					role: "assistant",
					message: { content: "not-array" },
				}),
				JSON.stringify(skillToolUse("survivor")),
			].join("\n"),
		);
		const out = parseCursorSessionFile(corrupt, new Set(["survivor"]));
		expect(out.map((i) => i.skillName)).toEqual(["survivor"]);
	});
	it("uses source-provided event ids and timestamps when present", () => {
		const file = writeSession([
			{
				id: "msg_1",
				timestamp: "2026-07-26T10:00:00.000Z",
				role: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "toolu_cursor_1",
							name: "Skill",
							input: { skill: "hatch-pet" },
						},
					],
				},
			},
			{
				id: "msg_2",
				timestamp: "2026-07-26T10:01:00.000Z",
				role: "user",
				message: {
					content: "<command-name>/hatch-pet</command-name>",
				},
			},
		]);

		const out = parseCursorSessionFile(file, new Set(["hatch-pet"]));
		expect(out).toHaveLength(2);
		expect(out[0]?.eventId).toBe("toolu_cursor_1");
		expect(out[0]?.timestamp).toBe("2026-07-26T10:00:00.000Z");
		expect(out[1]?.eventId).toBe("msg_2:cmd:0");
		expect(out[1]?.timestamp).toBe("2026-07-26T10:01:00.000Z");
	});

	it("produces identical deterministic identities across wall-clock times and avoids collisions", async () => {
		const file = writeSession([
			skillToolUse("hatch-pet"),
			skillToolUse("hatch-pet"),
			{
				role: "user",
				message: {
					content:
						"<command-name>/hatch-pet</command-name> <command-name>/hatch-pet</command-name>",
				},
			},
		]);

		const first = parseCursorSessionFile(file, new Set(["hatch-pet"]));
		await new Promise((r) => setTimeout(r, 20));
		const second = parseCursorSessionFile(file, new Set(["hatch-pet"]));

		expect(first).toHaveLength(4);
		expect(second).toEqual(first);
		const ids = new Set(first.map((i) => i.eventId));
		expect(ids.size).toBe(4);
		for (const inv of first) {
			expect(inv.eventId).toBeTruthy();
		}
	});

	it("inserts zero invocations on a second full rescan of unchanged Cursor data", async () => {
		const file = writeSession([
			{
				timestamp: "2026-07-26T10:00:00.000Z",
				role: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "toolu_cursor_99",
							name: "Skill",
							input: { skill: "hatch-pet" },
						},
					],
				},
			},
			userCommand("hatch-pet"),
		]);

		const db = new Database(":memory:");
		db.run(`
			CREATE TABLE skill_invocations (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				skill_name TEXT NOT NULL,
				timestamp TEXT NOT NULL,
				session_id TEXT,
				project TEXT,
				success INTEGER DEFAULT 1,
				agent TEXT,
				event_id TEXT
			)
		`);
		db.run(`
			CREATE TABLE skill_daily_stats (
				date TEXT NOT NULL,
				skill_name TEXT NOT NULL,
				count INTEGER DEFAULT 0,
				UNIQUE(date, skill_name)
			)
		`);

		const known = new Set(["hatch-pet"]);
		const firstPass = recordNewInvocations(
			db,
			getTrackedSet(db),
			parseCursorSessionFile(file, known),
		);
		expect(firstPass).toBe(2);

		await new Promise((r) => setTimeout(r, 1100));
		const secondPass = recordNewInvocations(
			db,
			getTrackedSet(db),
			parseCursorSessionFile(file, known),
		);
		expect(secondPass).toBe(0);
	});
});
