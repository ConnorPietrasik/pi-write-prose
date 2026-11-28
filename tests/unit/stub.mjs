// Stub of pi's model registry. streamSimple returns canned replies in order; a reply of "" is an empty completion (the retry path).

import { tmpdir } from "node:os";

export const fakeModel = {
	api: "openai-completions",
	provider: "omnissiah-writer",
	id: "Writer",
	contextWindow: 200_000,
	maxTokens: 200_000,
};

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const makeStream = (text) => ({
	async *[Symbol.asyncIterator]() {
		if (text) yield { type: "text_delta", delta: text };
	},
	async result() {
		return {
			role: "assistant",
			content: text ? [{ type: "text", text }] : [],
			api: fakeModel.api,
			provider: fakeModel.provider,
			model: fakeModel.id,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: zeroCost },
			stopReason: "stop",
		};
	},
});

export function makeCtx({ cwd = tmpdir(), replies = ["Stub prose."], found = true, auth = true } = {}) {
	const calls = [];
	const modelRegistry = {
		find: (provider, id) => (found && provider === fakeModel.provider && id === fakeModel.id ? fakeModel : undefined),
		hasConfiguredAuth: () => auth,
		streamSimple: (_model, request) => {
			calls.push(request);
			const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
			return makeStream(reply ?? "");
		},
	};
	return { ctx: { cwd, modelRegistry }, calls };
}
