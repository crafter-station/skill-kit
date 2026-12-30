import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { ProgressReporter } from "../../tui/progress";
import type { Invocation } from "../index";
import { recordNewInvocations } from "../index";
import type { ScanCache } from "../scan-cache";

function nonEmptyString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function parseTimestamp(value: unknown): string | undefined {
	const str = nonEmptyString(value);
	if (str) return str;
	if (typeof value === "number" && Number.isFinite(value)) {
		const date = new Date(value);
		if (!Number.isNaN(date.getTime())) {
			return date.toISOString();
		}
	}
	return undefined;
}

function extractTimestamp(
	obj: Record<string, unknown>,
	msg: Record<string, unknown>,
	block: Record<string, unknown> | undefined,
	fallback: string,
): string {
	return (
		parseTimestamp(block?.timestamp) ??
		parseTimestamp(obj.timestamp) ??
		parseTimestamp(obj.createdAt) ??
		parseTimestamp(obj.created_at) ??
		parseTimestamp(msg.timestamp) ??
		parseTimestamp(msg.createdAt) ??
		parseTimestamp(msg.created_at) ??
		fallback
	);
}

function extractEntryId(
	obj: Record<string, unknown>,
	msg: Record<string, unknown>,
): string | undefined {
	return (
		nonEmptyString(obj.id) ??
		nonEmptyString(obj.uuid) ??
		nonEmptyString(obj.messageId) ??
		nonEmptyString(obj.message_id) ??
		nonEmptyString(msg.id)
	);
}

export function parseCursorSessionFile(
	filePath: string,
	knownSkills: Set<string> = new Set(),
): Invocation[] {
	const results: Invocation[] = [];
	const sessionId = `cursor:${basename(filePath, ".jsonl")}`;

	let content: string;
	try {
		content = readFileSync(filePath, "utf-8");
	} catch {
		return results;
	}

	let fallbackTimestamp: string;
	try {
		fallbackTimestamp = statSync(filePath).mtime.toISOString();
	} catch {
		fallbackTimestamp = new Date(0).toISOString();
	}

	const lines = content.split("\n");
	for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
		const line = lines[lineIndex]!;
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}

		if (typeof entry !== "object" || entry === null) continue;
		const obj = entry as Record<string, unknown>;

		const role = obj.role as string | undefined;
		const msg = obj.message as
			| (Record<string, unknown> & {
					content: Array<Record<string, unknown>> | string;
			  })
			| undefined;
		if (!msg || typeof msg !== "object") continue;

		const entryId = extractEntryId(obj, msg);
		const contentArr = Array.isArray(msg.content) ? msg.content : [];

		if (role === "assistant") {
			for (let blockIndex = 0; blockIndex < contentArr.length; blockIndex++) {
				const block = contentArr[blockIndex];
				if (
					typeof block === "object" &&
					block !== null &&
					block.type === "tool_use" &&
					(block as { name?: string }).name === "Skill"
				) {
					const input = (block as { input?: Record<string, unknown> }).input;
					if (!input) continue;
					const skillName = (input.skill ?? input.name ?? input.skillName) as
						| string
						| undefined;
					if (skillName && knownSkills.has(skillName)) {
						const toolCallId =
							nonEmptyString(block.id) ??
							nonEmptyString(block.tool_use_id) ??
							nonEmptyString(block.call_id) ??
							nonEmptyString(block.callId);
						const eventId =
							toolCallId ??
							(entryId
								? `${entryId}:tool:${blockIndex}`
								: `line:${lineIndex}:tool:${blockIndex}`);
						results.push({
							skillName,
							timestamp: extractTimestamp(obj, msg, block, fallbackTimestamp),
							sessionId,
							agent: "cursor",
							eventId,
						});
					}
				}
			}
		}

		if (role === "user") {
			const text =
				typeof msg.content === "string"
					? msg.content
					: contentArr
							.filter(
								(
									b,
								): b is {
									type: string;
									text: string;
								} =>
									typeof b === "object" &&
									b !== null &&
									b.type === "text" &&
									typeof b.text === "string",
							)
							.map((b) => b.text)
							.join("\n");

			const commandRe =
				/<command-name>\/?([a-zA-Z][\w-]*(?::[\w-]*)*)<\/command-name>/g;
			let match: RegExpExecArray | null;
			let matchIndex = 0;
			while ((match = commandRe.exec(text)) !== null) {
				const currentMatchIndex = matchIndex++;
				const name = match[1]!;
				if (knownSkills.has(name)) {
					const eventId = entryId
						? `${entryId}:cmd:${currentMatchIndex}`
						: `line:${lineIndex}:cmd:${currentMatchIndex}`;
					results.push({
						skillName: name,
						timestamp: extractTimestamp(obj, msg, undefined, fallbackTimestamp),
						sessionId,
						agent: "cursor",
						eventId,
					});
				}
			}
		}
	}

	return results;
}

export function countCursorSessions(): number {
	let count = 0;
	const projectsDir = join(homedir(), ".cursor", "projects");
	if (existsSync(projectsDir)) {
		const glob = new Bun.Glob("**/agent-transcripts/**/*.jsonl");
		for (const _ of glob.scanSync({ cwd: projectsDir })) {
			count++;
		}
	}
	return count;
}

export async function scanCursorSessions(
	db: Database,
	trackedSet: Set<string>,
	knownSkills: Set<string> = new Set(),
	cache?: ScanCache,
	progress?: ProgressReporter,
): Promise<number> {
	let total = 0;

	const projectsDir = join(homedir(), ".cursor", "projects");
	if (existsSync(projectsDir)) {
		const glob = new Bun.Glob("**/agent-transcripts/**/*.jsonl");
		const files: string[] = [];
		for await (const file of glob.scan({ cwd: projectsDir, absolute: true })) {
			files.push(file);
		}
		let done = 0;
		for (const file of files) {
			done++;
			if (cache?.shouldSkip(file)) {
				progress?.update(done, files.length);
				continue;
			}
			const invocations = parseCursorSessionFile(file, knownSkills);
			total += recordNewInvocations(db, trackedSet, invocations);
			progress?.update(done, files.length);
		}
		progress?.finish();
	}

	return total;
}
