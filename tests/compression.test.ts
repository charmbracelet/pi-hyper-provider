import assert from "node:assert/strict";
import { test } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
	createAssistantMessageEventStream,
	type FetchFunction,
	type Model,
	normalizeContext,
	type ProviderStreams,
} from "@earendil-works/pi-ai";
import { compressRequests } from "../src/compression.ts";

const model: Model<"openai-completions"> = {
	id: "fixture-model",
	name: "Fixture",
	api: "openai-completions",
	provider: "hyper",
	baseUrl: "https://hyper.charm.land/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 1024,
};
const large = JSON.stringify({
	model: "fixture-model",
	messages: Array.from({ length: 40 }, (_, index) => ({ role: "user", content: `Read file ${index} and explain it.` })),
});
const small = JSON.stringify({ model: "fixture-model", messages: [] });

type Received = { encoding: string | null; authorization: string | null; body: string };

/** A fake Hyper that decodes what it receives and answers with `status`. */
function fakeHyper(status: (received: Received) => number) {
	const received: Received[] = [];
	const fetch: FetchFunction = async (_input, init) => {
		const headers = new Headers(init?.headers);
		const encoding = headers.get("Content-Encoding");
		const raw = init?.body;
		let body: string;
		if (typeof raw === "string") {
			assert.equal(encoding, null, "a string body is never encoded");
			body = raw;
		} else if (raw instanceof Uint8Array) {
			if (encoding === "br") body = brotliDecompressSync(raw).toString();
			else if (encoding === "gzip") body = gunzipSync(raw).toString();
			else assert.fail(`binary body with encoding ${encoding}`);
		} else {
			assert.fail(`unexpected body ${typeof raw}`);
		}
		const entry = { encoding, authorization: headers.get("Authorization"), body };
		received.push(entry);
		return new Response("{}", { status: status(entry) });
	};
	return { received, fetch };
}

/** Sends bodies the way the OpenAI SDK does, through one compressing API. */
function hyperClient(server: FetchFunction) {
	let wrapped: FetchFunction | undefined;
	const capture: ProviderStreams["stream"] = (_model, _context, options) => {
		wrapped = options?.fetch;
		return createAssistantMessageEventStream();
	};
	const api = compressRequests({ stream: capture, streamSimple: capture });
	return async (body: string, via: "stream" | "streamSimple" = "streamSimple"): Promise<number> => {
		api[via](model, normalizeContext({ messages: [] }), { fetch: server });
		assert.ok(wrapped, `${via} passes a fetch to the adapter`);
		const response = await wrapped("https://hyper.charm.land/v1/chat/completions", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" },
			body,
		});
		return response.status;
	};
}

test("large JSON bodies reach Hyper brotli-compressed and intact; small ones go plain", async () => {
	const hyper = fakeHyper(() => 200);
	const send = hyperClient(hyper.fetch);
	await send(large, "stream");
	await send(large, "streamSimple");
	await send(small);
	assert.deepEqual(
		hyper.received.map((entry) => entry.encoding),
		["br", "br", null],
	);
	assert.deepEqual(
		hyper.received.map((entry) => entry.body),
		[large, large, small],
	);
	for (const entry of hyper.received) assert.equal(entry.authorization, "Bearer fixture");
});

test("a refused encoding falls back to the next and is skipped afterwards", async () => {
	const hyper = fakeHyper((entry) => (entry.encoding === "br" ? 415 : 200));
	const send = hyperClient(hyper.fetch);
	assert.equal(await send(large), 200);
	assert.equal(await send(large), 200);
	assert.deepEqual(
		hyper.received.map((entry) => entry.encoding),
		["br", "gzip", "gzip"],
	);
});

test("when every encoding is refused, Hyper gets plain bodies from then on", async () => {
	const hyper = fakeHyper((entry) => (entry.encoding === null ? 200 : 400));
	const send = hyperClient(hyper.fetch);
	assert.equal(await send(large), 200);
	assert.equal(await send(large), 200);
	assert.deepEqual(
		hyper.received.map((entry) => entry.encoding),
		["br", "gzip", null, null],
	);
});

test("a request Hyper rejects whatever its encoding keeps trying encodings next time", async () => {
	const hyper = fakeHyper(() => 400);
	const send = hyperClient(hyper.fetch);
	assert.equal(await send(large), 400);
	assert.equal(await send(large), 400);
	assert.deepEqual(
		hyper.received.map((entry) => entry.encoding),
		["br", "gzip", null, "br", "gzip", null],
	);
});

test("statuses that can follow billed work are never replayed", async () => {
	const hyper = fakeHyper(() => 500);
	const send = hyperClient(hyper.fetch);
	assert.equal(await send(large), 500);
	assert.deepEqual(
		hyper.received.map((entry) => entry.encoding),
		["br"],
	);
});
