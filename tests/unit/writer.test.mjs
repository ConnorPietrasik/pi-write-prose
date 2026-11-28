// Drives the real execute() against a stubbed model registry (stub.mjs); no network, no API key, no model.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import registerWriter from "../../extensions/write-prose.ts";
import { makeCtx } from "./stub.mjs";

let tool;
registerWriter({ registerTool: (t) => (tool = t) });

async function withTmp(fn) {
	const dir = await mkdtemp(join(tmpdir(), "write-prose-test-"));
	try {
		return await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

const userText = (request) => request.messages[request.messages.length - 1].content[0].text;

test("registers the write_prose tool", () => {
	assert.equal(tool.name, "write_prose");
	assert.equal(typeof tool.execute, "function");
});

test("fails cleanly when the model is unknown", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir, found: false });
		const res = await tool.execute("t", { task: "Write something" }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /not found in models\.json/);
		assert.equal(calls.length, 0);
	});
});

test("fails cleanly when the model has no credentials", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir, auth: false });
		const res = await tool.execute("t", { task: "Write something" }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /no configured credentials/);
		assert.equal(calls.length, 0);
	});
});

test("requires task unless it is a revision", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", {}, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /params\.task is required/);
		assert.equal(calls.length, 0);
	});
});

test("requires notes when previous is set", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous: "Old draft." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /params\.notes is required/);
		assert.equal(calls.length, 0);
	});
});

test("hard-fails over the byte cap without calling the writer", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "big.md"), "a".repeat(400_001));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["big.md"] }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /over the 400000 byte cap/);
		assert.match(res.content[0].text, /400001 bytes/);
		assert.equal(calls.length, 0);
	});
});

test("accepts material at exactly the byte cap", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "edge.md"), "b".repeat(400_000));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["edge.md"] }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(calls.length, 1);
	});
});

test("hard-fails over the file cap without calling the writer", async () => {
	await withTmp(async (dir) => {
		const paths = [];
		for (let i = 0; i < 25; i++) {
			paths.push(`f${i}.md`);
			await writeFile(join(dir, `f${i}.md`), "tiny");
		}
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /25 paths passed, 24 file cap/);
		assert.equal(calls.length, 0);
	});
});

test("writes to output_path and reports the write", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "src.md"), "Source material here.");
		const { ctx, calls } = makeCtx({ cwd: dir, replies: ["Hello from the stub writer."] });
		const res = await tool.execute("t", { task: "Write a blurb", paths: ["src.md"], output_path: join(dir, "README.md") }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.match(res.content[0].text, /Wrote .*README\.md \(5 words, 1 lines\)/);
		assert.match(res.content[0].text, /The piece:\n---\nHello from the stub writer\.\n---/);
		assert.equal(await readFile(join(dir, "README.md"), "utf8"), "Hello from the stub writer.\n");
		assert.match(userText(calls[0]), /Source material here\./);
		assert.match(userText(calls[0]), /src\.md/);
		assert.equal(calls[0].messages.length, 1);
	});
});

test("strips an outer fence the writer wraps the piece in", async () => {
	await withTmp(async (dir) => {
		const { ctx } = makeCtx({ cwd: dir, replies: ["```markdown\nUnfenced prose body.\n```"] });
		const res = await tool.execute("t", { task: "Write", output_path: join(dir, "out.md") }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(await readFile(join(dir, "out.md"), "utf8"), "Unfenced prose body.\n");
	});
});

test("reports an over-budget piece next to the write", async () => {
	await withTmp(async (dir) => {
		const { ctx } = makeCtx({ cwd: dir, replies: ["one two three four five six seven eight nine ten eleven twelve"] });
		const res = await tool.execute("t", { task: "Write", words: 5, output_path: join(dir, "out.md") }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(res.details.budget, 5);
		assert.equal(res.details.words, 12);
		assert.match(res.content[0].text, /Over the requested 5-word budget \(12 words\)/);
		assert.match(res.content[0].text, /previous_path=\".*out\.md\"/);
	});
});

test("returns small prose inline", async () => {
	await withTmp(async (dir) => {
		const prose = "Inline prose, small enough to paste back.";
		const { ctx } = makeCtx({ cwd: dir, replies: [prose] });
		const res = await tool.execute("t", { task: "Write" }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(res.content[0].text, prose);
	});
});

test("a long output_path piece is not duplicated into the result", async () => {
	await withTmp(async (dir) => {
		const prose = Array.from({ length: 60 }, (_, i) => `Section ${i} says something mark-${i} about the topic.`).join("\n");
		const { ctx } = makeCtx({ cwd: dir, replies: [prose] });
		const res = await tool.execute("t", { task: "Write", output_path: join(dir, "long.md") }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.match(res.content[0].text, /on disk only; read it back to verify accuracy/);
		assert.ok(!res.content[0].text.includes("mark-30"), "partial copy leaked into the result");
		assert.equal(await readFile(join(dir, "long.md"), "utf8"), `${prose}\n`);
	});
});

test("spills prose over the inline limit to a temp file", async () => {
	const { ctx } = makeCtx({ cwd: tmpdir(), replies: ["x".repeat(25_000)] });
	const res = await tool.execute("t", { task: "Write" }, undefined, undefined, ctx);
	assert.equal(res.isError, undefined);
	assert.match(res.content[0].text, /too large to return inline/);
	assert.match(res.content[0].text, /Read it back to verify accuracy before moving it/);
	assert.ok(!res.content[0].text.includes("x".repeat(50)), "partial copy leaked into the result");
	assert.ok(res.details.spilledTo);
	try {
		assert.equal(await readFile(res.details.spilledTo, "utf8"), `${"x".repeat(25_000)}\n`);
	} finally {
		await rm(res.details.spilledTo, { force: true });
	}
});

test("retries once when the writer reasons to an empty answer", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir, replies: ["", "The second draft is here."] });
		const res = await tool.execute("t", { task: "Write", output_path: join(dir, "out.md") }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(res.details.retried, true);
		assert.equal(calls.length, 2);
		assert.match(userText(calls[1]), /An earlier attempt returned commentary instead of prose/);
	});
});

test("plays the revision back as the writer's own earlier answer", async () => {
	await withTmp(async (dir) => {
		const previous = "An old draft that needs work.";
		const { ctx, calls } = makeCtx({ cwd: dir, replies: ["A tightened draft."] });
		const res = await tool.execute("t", { previous, notes: "Cut it in half." }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		const messages = calls[0].messages;
		assert.equal(messages.length, 3);
		assert.match(messages[0].content[0].text, /Task: revise the piece below exactly as requested\./);
		assert.equal(messages[1].role, "assistant");
		assert.equal(messages[1].content[0].text, previous);
		assert.match(messages[2].content[0].text, /Cut it in half\./);
		assert.match(messages[2].content[0].text, /Return the complete revised piece, nothing else\./);
	});
});

test("previous_path reads the piece from disk and plays it back as the writer's own earlier answer", async () => {
	await withTmp(async (dir) => {
		const piece = "A file-borne draft that needs work.\nSecond paragraph.";
		const path = join(dir, "draft.md");
		await writeFile(path, piece);
		const { ctx, calls } = makeCtx({ cwd: dir, replies: ["A tightened draft."] });
		const res = await tool.execute("t", { previous_path: "draft.md", notes: "Cut it in half." }, undefined, undefined, ctx);
		assert.equal(res.isError, undefined);
		assert.equal(res.details.previousFrom, path);
		const messages = calls[0].messages;
		assert.equal(messages.length, 3);
		assert.equal(messages[1].role, "assistant");
		assert.equal(messages[1].content[0].text, piece);
		assert.match(messages[2].content[0].text, /Cut it in half\./);
		assert.match(messages[2].content[0].text, /Return the complete revised piece, nothing else\./);
	});
});

test("requires notes when previous_path is set", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "d.md"), "A draft.");
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous_path: "d.md" }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /params\.notes is required/);
		assert.equal(calls.length, 0);
	});
});

test("rejects previous and previous_path together", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous: "A draft.", previous_path: "d.md", notes: "Tighten." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /only one of params\.previous or params\.previous_path/);
		assert.equal(calls.length, 0);
	});
});

test("a missing previous_path file is a hard error, not a note", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous_path: "missing.md", notes: "Tighten." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /Could not read the previous piece/);
		assert.match(res.content[0].text, /missing\.md: .*ENOENT/);
		assert.equal(calls.length, 0);
	});
});

test("a binary previous_path file is a hard error", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous_path: "blob.bin", notes: "Tighten." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /blob\.bin is binary/);
		assert.equal(calls.length, 0);
	});
});

test("a directory previous_path is a hard error", async () => {
	await withTmp(async (dir) => {
		await mkdir(join(dir, "sub"));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous_path: "sub", notes: "Tighten." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /sub is not a file/);
		assert.equal(calls.length, 0);
	});
});

test("a previous piece over the byte cap is a hard error without calling the writer", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "big.md"), "a".repeat(400_001));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { previous_path: "big.md", notes: "Tighten." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /400001 bytes/);
		assert.match(res.content[0].text, /over the 400000 byte cap/);
		assert.equal(calls.length, 0);
	});
});

test("a missing file is a hard error, not a note", async () => {
	await withTmp(async (dir) => {
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["missing.md"], source_material: "Some material." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /missing\.md: .*ENOENT/);
		assert.equal(calls.length, 0);
	});
});

test("a binary file is a hard error, not a skip", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["blob.bin"], source_material: "Some material." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /blob\.bin is binary/);
		assert.equal(calls.length, 0);
	});
});

test("a directory path is a hard error", async () => {
	await withTmp(async (dir) => {
		await mkdir(join(dir, "sub"));
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["sub"], source_material: "Some material." }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /sub is not a file/);
		assert.equal(calls.length, 0);
	});
});

test("one bad path hard-fails the whole call, even if the rest are fine", async () => {
	await withTmp(async (dir) => {
		await writeFile(join(dir, "good.md"), "Fine material.");
		const { ctx, calls } = makeCtx({ cwd: dir });
		const res = await tool.execute("t", { task: "Write", paths: ["good.md", "missing.md"] }, undefined, undefined, ctx);
		assert.equal(res.isError, true);
		assert.match(res.content[0].text, /missing\.md: .*ENOENT/);
		assert.equal(calls.length, 0);
	});
});
