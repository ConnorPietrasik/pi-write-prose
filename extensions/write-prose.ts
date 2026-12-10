/**
 * write_prose - delegate human-facing prose to a dedicated writing model.
 *
 * Model selection: `PI_WRITER_MODEL="provider/modelId"` overrides the default.
 *
 * Reasoning is always on (the writer invents facts without it): medium by default,
 * `thorough` raises it to xhigh for prose that has to be exactly right.
 */

import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { uuidv7, type AssistantMessage, type TextContent, type Usage } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI, type ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";

const DEFAULT_WRITER = "omnissiah-writer/Writer";

/** ~100k tokens at ~4 bytes/token: half the default writer's 200k context. Lower if PI_WRITER_MODEL has a smaller window. */
const MAX_SOURCE_BYTES_TOTAL = 400_000;
const MAX_SOURCE_FILES = 24;
/** Prose larger than this, with no output_path, spills to a temp file instead of the context. */
const MAX_INLINE_BYTES = 20_000;
const PREVIEW_CHARS = 900;
const STREAM_UPDATE_MS = 200;

type Reasoning = "medium" | "xhigh";

const SYSTEM_PROMPT = `You are a professional writer. You produce clear, natural, human-readable prose for real readers.

Hard rules:
- Return only the finished piece. No preamble, no plan, no self-description, no "Here is the draft", no closing notes.
- Match the requested format, tone, and length exactly. A stated word count is a hard budget: stay within 20 percent.
- Accuracy over enthusiasm. State only what the material supports; never invent features, version numbers, benchmarks, dates, or abilities.`;

interface WriterDetails {
	model?: string;
	outputPath?: string;
	spilledTo?: string;
	words?: number;
	lines?: number;
	bytes?: number;
	overwroteBytes?: number;
	filesRead?: string[];
	previousFrom?: string;
	stopReason?: string;
	reasoningLevel?: Reasoning;
	budget?: number;
	thinkingChars?: number;
	retried?: boolean;
}

const Parameters = Type.Object({
	task: Type.Optional(
		Type.String({
			description:
				"What to write: audience, purpose. Omit only for a revision, where notes carry the instruction.",
		}),
	),
	format: Type.Optional(
		Type.String({
			description: 'Output format, e.g. "markdown README with headings", "plain text email", "one paragraph"',
		}),
	),
	paths: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"Files to read and base the prose on, in whatever order the task wants. `~`-relative, absolute, or cwd-relative. Preferred over pasting material into source_material, and note that the writer cannot see the conversation, so everything it needs goes here or in source_material.",
		}),
	),
	source_material: Type.Optional(
		Type.String({ description: "Text the writer should base the piece on, if you already have it in context" }),
	),
	output_path: Type.Optional(
		Type.String({
			description:
				"Write the finished prose to this file instead of returning it (`~`-relative, absolute, or cwd-relative). Only a short preview comes back, so the piece is never re-typed into your context. Use this whenever the deliverable is a file.",
		}),
	),
	previous: Type.Optional(
		Type.String({
			description:
				"The current text, when revising instead of drafting (pair with notes). Use previous_path instead when the piece is in a file.",
		}),
	),
	previous_path: Type.Optional(
		Type.String({
			description:
				"File containing the current piece, when revising instead of drafting (pair with notes). The tool reads it, so do not paste the text. `~`-relative, absolute, or cwd-relative.",
		}),
	),
	notes: Type.Optional(
		Type.String({
			description: "What to change in the previous piece (previous or previous_path): cut length, fix tone, restructure, address feedback",
		}),
	),
	thorough: Type.Optional(
		Type.Boolean({
			description:
				"Reason much harder before writing: minutes instead of seconds, for prose you will publish or that must be exactly right. False (default) already reasons at medium.",
		}),
	),
	words: Type.Optional(
		Type.Number({
			description:
				"Hard word budget. Enforce the length the user asked for here rather than only mentioning it in the task text.",
		}),
	),
});

type Params = {
	task?: string;
	format?: string;
	paths?: string[];
	source_material?: string;
	output_path?: string;
	previous?: string;
	previous_path?: string;
	notes?: string;
	thorough?: boolean;
	words?: number;
};

const zeroUsage = (): Usage => ({
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const tidy = (path: string) => {
	const home = homedir();
	return path.startsWith(home + "/") ? `~/${relative(home, path)}` : path;
};

const expand = (raw: string, cwd: string) =>
	raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : isAbsolute(raw) ? raw : resolve(cwd, raw);

const stats = (text: string) => ({
	words: text.trim() ? text.trim().split(/\s+/).length : 0,
	lines: text.split("\n").length,
	bytes: Buffer.byteLength(text, "utf8"),
});

const preview = (text: string) => {
	if (text.length <= PREVIEW_CHARS) return text;
	const cut = text.slice(0, PREVIEW_CHARS);
	return `${cut.slice(0, cut.lastIndexOf(" ") > PREVIEW_CHARS / 2 ? cut.lastIndexOf(" ") : PREVIEW_CHARS)}\n…`;
};

/** The writer sometimes wraps a whole Markdown file in a fence. */
const stripOuterFence = (text: string) => {
	const trimmed = text.trim();
	const match = /^```[a-zA-Z]*\n([\s\S]*?)\n```$/.exec(trimmed);
	return match ? match[1] : text;
};

/**
 * Every passed path must be a readable text file, or the call hard-fails: the caller re-selects
 * paths or supplies source_material rather than the writer working from less than it was told to use.
 */
type SourceLoad =
	| { ok: true; blocks: string[]; read: string[] }
	| { ok: false; error: string };

const unusable = (problems: string[]): SourceLoad => ({
	ok: false,
	error:
		`Unusable source file${problems.length === 1 ? "" : "s"}: ${problems.join("; ")}. ` +
		"Pass only the text files the piece needs, or put their content in source_material.",
});

async function readSource(cwd: string, paths: string[]): Promise<SourceLoad> {
	if (paths.length > MAX_SOURCE_FILES) {
		return { ok: false, error: `${paths.length} paths passed, ${MAX_SOURCE_FILES} file cap. Pass only the files the piece needs.` };
	}

	const problems: string[] = [];
	let total = 0;
	const selected: Array<{ path: string; size: number }> = [];
	for (const raw of paths) {
		const path = expand(raw, cwd);
		try {
			const info = await stat(path);
			if (!info.isFile()) {
				problems.push(`${tidy(path)} is not a file`);
				continue;
			}
			selected.push({ path, size: info.size });
			total += info.size;
		} catch (error) {
			problems.push(`${tidy(path)}: ${(error as Error).message}`);
		}
	}
	if (problems.length) return unusable(problems);
	if (total > MAX_SOURCE_BYTES_TOTAL) {
		return {
			ok: false,
			error:
				`Source material is ${total} bytes across ${selected.length} file${selected.length === 1 ? "" : "s"}, over the ${MAX_SOURCE_BYTES_TOTAL} byte cap ` +
				`(${selected.map((s) => `${tidy(s.path)} ${s.size} bytes`).join(", ")}). ` +
				"Pass fewer or smaller files, or use source_material with just the relevant excerpts.",
		};
	}

	const blocks: string[] = [];
	const read: string[] = [];
	for (const { path } of selected) {
		try {
			const buffer = await readFile(path);
			if (buffer.subarray(0, 4096).includes(0)) {
				problems.push(`${tidy(path)} is binary`);
				continue;
			}
			read.push(tidy(path));
			blocks.push(`--- ${tidy(path)} ---\n${buffer.toString("utf8")}`);
		} catch (error) {
			problems.push(`${tidy(path)}: ${(error as Error).message}`);
		}
	}
	if (problems.length) return unusable(problems);
	return { ok: true, blocks, read };
}

/**
 * The piece being revised must be a readable text file, or the call hard-fails the same way bad
 * source paths do: the caller fixes the path or passes the text in previous instead.
 */
type PreviousLoad =
	| { ok: true; text: string; path: string }
	| { ok: false; error: string };

async function readPrevious(cwd: string, rawPath: string): Promise<PreviousLoad> {
	const path = expand(rawPath, cwd);
	let size: number;
	try {
		const info = await stat(path);
		if (!info.isFile()) return { ok: false, error: `${tidy(path)} is not a file` };
		size = info.size;
	} catch (error) {
		return { ok: false, error: `${tidy(path)}: ${(error as Error).message}` };
	}
	if (size > MAX_SOURCE_BYTES_TOTAL) {
		return {
			ok: false,
			error: `Previous piece is ${size} bytes, over the ${MAX_SOURCE_BYTES_TOTAL} byte cap (the writer's context). Shorten the piece on disk first.`,
		};
	}
	let buffer: Buffer;
	try {
		buffer = await readFile(path);
	} catch (error) {
		return { ok: false, error: `${tidy(path)}: ${(error as Error).message}` };
	}
	if (buffer.subarray(0, 4096).includes(0)) return { ok: false, error: `${tidy(path)} is binary` };
	return { ok: true, text: buffer.toString("utf8"), path };
}

function buildMessages(
	params: Params,
	source: string,
	previous: string | undefined,
	model: { api: string; provider: string; id: string },
	retry = false,
) {
	const user = (text: string) => ({
		role: "user" as const,
		content: [{ type: "text" as const, text }],
		timestamp: Date.now(),
	});

	const brief = [
		params.task ? `Task: ${params.task}` : "Task: revise the piece below exactly as requested.",
		params.format ? `Format: ${params.format}` : undefined,
		params.words
			? `Length: ${params.words} words, hard limit ${Math.round(params.words * 1.2)}.`
			: undefined,
		source ? `Material to base the piece on:\n\n${source}` : "",
		retry ? "An earlier attempt returned commentary instead of prose. Return the finished piece now, and nothing else." : undefined,
	].filter(Boolean);

	if (!previous) return [user(brief.join("\n\n"))];

	const notes = params.notes ?? "Tighten it.";
	return [
		user(brief.join("\n\n")),
		{
			role: "assistant" as const,
			content: [{ type: "text" as const, text: previous }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: zeroUsage(),
			stopReason: "stop" as const,
			timestamp: Date.now(),
		},
		user(
			[
				`Revise the piece above.\n\nChanges requested:\n${notes}`,
				params.words ? `Length: ${params.words} words, hard limit ${Math.round(params.words * 1.2)}.` : undefined,
				"Return the complete revised piece, nothing else.",
			]
				.filter(Boolean)
				.join("\n\n"),
		),
	];
}

const writeProseTool = defineTool({
	name: "write_prose",
	label: "Write Prose",
	description:
		"Write or revise human-facing prose (READMEs, docs, guides, changelogs, release notes, emails, marketing copy, UI strings) on a dedicated writing model. " +
		"The writer cannot see this conversation, so pass everything it needs in paths or source_material. " +
		"Set output_path for file deliverables (the prose lands on disk and only a preview returns) and words for a length budget.",
	promptSnippet:
		"Write human-facing prose (docs, READMEs, changelogs, release notes, emails, copy) on the dedicated writer model",
	promptGuidelines: [
		"write_prose is the tool for human-facing prose: READMEs, docs, guides, changelogs, release notes, emails, marketing copy, UI strings. Call it whenever such a deliverable runs longer than a few sentences, even when you could write it yourself.",
		"Do not use write_prose for code, code comments, or your own replies to the user.",
		"The writer model cannot see this conversation or the repository, so give write_prose everything it needs through paths (preferred) or source_material.",
		"Set output_path whenever the deliverable is a file, so the prose is written to disk.",
		"To revise a piece that is a file, call write_prose again with previous_path (the file) and notes (what to change); for a piece not on disk, use previous with the exact current text. Do not rewrite the whole piece yourself; for small changes like a typo or a one-line fix, just edit it directly.",
		"write_prose already reasons at medium, which is good enough for many tasks; set thorough=true for prose you will publish or that must be exactly right.",
	],
	executionMode: "parallel",
	parameters: Parameters,

	async execute(_toolCallId, params: Params, signal, onUpdate, ctx: ExtensionToolContext) {
		const [provider, ...rest] = (process.env.PI_WRITER_MODEL?.trim() || DEFAULT_WRITER).split("/");
		const modelId = rest.join("/");
		const model = modelId ? ctx.modelRegistry.find(provider, modelId) : undefined;
		const unavailable = (why: string) => ({
			content: [
				{
					type: "text" as const,
					text: `Writer model ${provider}/${modelId} unavailable: ${why} Write the prose yourself and mention that the writer model was unavailable.`,
				},
			],
			details: { model: `${provider}/${modelId}` } as WriterDetails,
			isError: true,
		});
		if (!model) return unavailable("not found in models.json (override with PI_WRITER_MODEL=provider/modelId).");
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) return unavailable("no configured credentials.");
		if (params.previous && params.previous_path) {
			return {
				content: [{ type: "text", text: "Pass only one of params.previous or params.previous_path, not both." }],
				details: {},
				isError: true,
			};
		}
		if (!params.task && !params.previous && !params.previous_path) {
			return {
				content: [{ type: "text", text: "params.task is required, unless this call is a revision (previous or previous_path plus notes)." }],
				details: {},
				isError: true,
			};
		}
		if ((params.previous || params.previous_path) && !params.notes) {
			return {
				content: [{ type: "text", text: "params.notes is required when params.previous or params.previous_path is set: say what to change." }],
				details: { model: `${model.provider}/${model.id}` },
				isError: true,
			};
		}

		const modelRef = `${model.provider}/${model.id}`;
		const sourceParts: string[] = [];
		if (params.source_material?.trim()) sourceParts.push(params.source_material.trim());
		let files: Extract<SourceLoad, { ok: true }> | undefined;
		if (params.paths?.length) {
			const loaded = await readSource(ctx.cwd, params.paths);
			if (!loaded.ok) {
				return {
					content: [{ type: "text", text: loaded.error }],
					details: { model: modelRef } as WriterDetails,
					isError: true,
				};
			}
			files = loaded;
		}
		if (files?.blocks.length) sourceParts.push(files.blocks.join("\n\n"));

		const source = sourceParts.join("\n\n");

		// previous_path: the piece is on disk, so the caller passes a path instead of re-typing the text.
		let previous: string | undefined = params.previous;
		let previousFrom: string | undefined;
		if (params.previous_path) {
			const loaded = await readPrevious(ctx.cwd, params.previous_path);
			if (!loaded.ok) {
				return {
					content: [
						{
							type: "text" as const,
							text: `Could not read the previous piece: ${loaded.error}. Fix the path, or pass the current text in params.previous.`,
						},
					],
					details: { model: modelRef } as WriterDetails,
					isError: true,
				};
			}
			previous = loaded.text;
			previousFrom = tidy(loaded.path);
		}

		// No max_tokens or thinking_token_budget on purpose: the tool never caps reasoning.
		// Raw body keys: OpenAI-compatible servers read them, other providers ignore them.
		const requestOptions = (level: Reasoning) => ({
			signal,
			// Fresh session and no cache retention: keep the writer off the main session's prompt cache.
			sessionId: uuidv7(),
			cacheRetention: "none" as const,
			samplingParams: { reasoning_effort: level, thinking: { type: "enabled" } },
		});

		const runWriter = async (retry: boolean, level: Reasoning) => {
			const stream = ctx.modelRegistry.streamSimple(
				model,
				{ systemPrompt: SYSTEM_PROMPT, messages: buildMessages(params, source, previous, model, retry) },
				requestOptions(level),
			);
			let streamed = "";
			let reasoning = "";
			let failure: string | undefined;
			let lastUpdate = 0;
			const publish = () => {
				if (!onUpdate || Date.now() - lastUpdate < STREAM_UPDATE_MS) return;
				lastUpdate = Date.now();
				onUpdate({
					content: [{ type: "text" as const, text: streamed || reasoning }],
					details: { model: modelRef, stopReason: streamed ? "streaming" : "thinking", ...stats(streamed) } as WriterDetails,
				});
			};
			for await (const event of stream) {
				if (event.type === "text_delta") streamed += event.delta;
				else if (event.type === "thinking_delta") reasoning += event.delta;
				else if (event.type === "error") failure = event.error.errorMessage ?? event.reason;
				publish();
			}
			const message: AssistantMessage = await stream.result();
			const text = message.content
				.filter((block): block is TextContent => block.type === "text")
				.map((block) => block.text)
				.join("\n")
				.trim();
			return { message, text: text || streamed.trim(), reasoningChars: reasoning.length, failure };
		};

		// The writer occasionally ends a turn with an empty answer ("stop", no content, nowhere near a limit); re-roll at the same effort.
		const level: Reasoning = params.thorough ? "xhigh" : "medium";
		let retried = false;
		let run = await runWriter(false, level);
		if (!run.text && !signal?.aborted && !run.failure) {
			retried = true;
			run = await runWriter(true, level);
		}
		const { message, text } = run;

		const base: WriterDetails = {
			model: modelRef,
			filesRead: files?.read,
			previousFrom,
			stopReason: message.stopReason,
			reasoningLevel: level,
			thinkingChars: run.reasoningChars,
			retried,
		};
		if (signal?.aborted) {
			return {
				content: [{ type: "text", text: `Writer call aborted. Partial text:\n\n${run.text}` }],
				details: base,
				usage: message.usage,
				isError: true,
			};
		}
		if (!text) {
			return {
				content: [
					{
						type: "text",
						text: `Writer model returned no prose after a retry (${run.failure ?? message.errorMessage ?? message.stopReason}; it reasoned ${run.reasoningChars} chars and produced ${message.usage.output} output tokens)${
							message.stopReason === "length" ? ", raise the target length or split the piece" : ""
						}).`,
					},
				],
				details: base,
				usage: message.usage,
				isError: true,
			};
		}

		const prose = stripOuterFence(text).trim();
		const counts = stats(prose);
		const budgetNote =
			params.words !== undefined && counts.words > Math.round(params.words * 1.2)
				? `Over the requested ${params.words}-word budget (${counts.words} words). If the length matters, call write_prose again with ${
						params.output_path ? `previous_path="${tidy(expand(params.output_path, ctx.cwd))}"` : "previous"
					} and notes="cut to about ${params.words} words".`
				: undefined;

		if (params.output_path) {
			const path = expand(params.output_path, ctx.cwd);
			let overwroteBytes: number | undefined;
			try {
				const existing = await stat(path).catch(() => undefined);
				if (existing?.isDirectory()) throw new Error("path is a directory");
				if (existing?.isFile()) overwroteBytes = existing.size;
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, `${prose}\n`, "utf8");
			} catch (error) {
				return {
					content: [{ type: "text", text: `Writer produced prose but could not write ${tidy(path)}: ${(error as Error).message}` }],
					details: { ...base, ...counts },
					usage: message.usage,
					isError: true,
				};
			}
			// The result never carries a partial copy of the piece: a truncated preview would be paid
			// for twice (here plus the verification read it does not substitute for). Only the full
			// text comes back, and only when it is short enough to be the whole deliverable.
			const wholePiece = prose.length <= PREVIEW_CHARS;
			return {
				content: [
					{
						type: "text",
						text: [
							`Wrote ${tidy(path)} (${counts.words} words, ${counts.lines} lines)${
								overwroteBytes !== undefined ? `, replaced a ${overwroteBytes}-byte file` : ""
							}.`,
							wholePiece
								? `The piece:\n---\n${prose}\n---`
								: "The piece is on disk only; read it back to verify accuracy before treating it as done.",
							`For large changes, call write_prose again with previous_path="${tidy(path)}" and notes instead of rewriting it yourself.`,
							budgetNote,
						].join("\n\n"),
					},
				],
				details: { ...base, ...counts, outputPath: path, overwroteBytes, budget: params.words },
				usage: message.usage,
			};
		}

		if (counts.bytes > MAX_INLINE_BYTES) {
			const path = join(tmpdir(), `pi-write-prose-${uuidv7().slice(0, 8)}.md`);
			await writeFile(path, `${prose}\n`, "utf8");
			return {
				content: [
					{
						type: "text",
						text: [
							`Prose is ${counts.words} words (${counts.lines} lines), too large to return inline. Saved to ${path}.`,
							"Read it back to verify accuracy before moving it.",
							`Move it into place (for example: cp ${path} <target>), or call write_prose again with output_path.`,
						].join("\n\n"),
					},
				],
				details: { ...base, ...counts, spilledTo: path },
				usage: message.usage,
			};
		}

		return {
			content: [{ type: "text", text: prose }],
			details: { ...base, ...counts, budget: params.words },
			usage: message.usage,
		};
	},

	renderCall(args: Params, theme, _context) {
		const notes = args.paths?.length ? ` + ${args.paths.length} file${args.paths.length === 1 ? "" : "s"}` : "";
		const from = args.previous_path ? ` revising ${args.previous_path}` : "";
		const where = args.previous || args.previous_path ? "revision" : args.format ?? "prose";
		return new Text(`${theme.fg("toolTitle", theme.bold("write_prose "))}${theme.fg("text", where)}${theme.fg("muted", from + notes)}\n${theme.fg("muted", preview(args.task ?? `revision: ${args.notes ?? ""}`))}`, 0, 0);
	},

	renderResult(result, { expanded, isPartial }, theme, _context) {
		const details = (result.details ?? {}) as WriterDetails;
		const body = result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");

		if (isPartial) {
			const tail = body.split("\n").slice(-8).join("\n");
			const label = details.stopReason === "thinking" ? "thinking…" : "writing…";
			return new Text(`${theme.fg("accent", `${label} `)}${theme.fg("dim", `${stats(body).words} words`)}\n${theme.fg("dim", tail)}`, 0, 0);
		}
		if (result.isError) return new Text(`${theme.fg("error", "✗ ")}${theme.fg("text", body)}`, 0, 0);

		const where = details.outputPath
			? theme.fg("accent", tidy(details.outputPath))
			: details.spilledTo
				? theme.fg("warning", `spilled to ${tidy(details.spilledTo)}`)
				: theme.fg("muted", "returned inline");
		const over = details.budget !== undefined && (details.words ?? 0) > details.budget * 1.2;
		const counts = `${details.words ?? 0}${details.budget !== undefined ? `/${details.budget}` : ""} words${over ? " (over budget)" : ""}${details.reasoningLevel === "xhigh" ? " · thorough" : ""}${details.filesRead?.length ? `, read ${details.filesRead.length} file${details.filesRead.length === 1 ? "" : "s"}` : ""}`;
		const usage = result.usage ? ` · ↑${result.usage.input} ↓${result.usage.output} $${result.usage.cost.total.toFixed(4)}` : "";
		const retriedNote = details.retried ? theme.fg("warning", " · retried") : "";
		const head = `${theme.fg("success", "✓ ")}${where} ${theme.fg("muted", `${counts} · ${details.model ?? ""}${usage}`)}${retriedNote}`;
		if (!expanded) return new Text(head, 0, 0);
		return new Text(`${head}\n\n${theme.fg("text", body)}`, 0, 0);
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(writeProseTool);
}
