import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

// Pi captures the original fetch here and preserves overrides installed afterward.
await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js");

// Preloaded only in isolated CLI smoke-test subprocesses. Never call real fetch.
globalThis.fetch = async (input, init) => {
	const request = input instanceof Request ? input : new Request(input, init);
	const url = request.url;
	const logPath = process.env.HYPER_TEST_REQUEST_LOG;
	assert.ok(logPath);
	appendFileSync(
		logPath,
		`${url}\t${request.headers.get("Authorization") ?? ""}\t${request.headers.get("X-Session-Affinity") ?? ""}\t${request.headers.get("Content-Encoding") ?? ""}\n`,
	);
	if (url === "https://hyper.charm.land/v1/credits") return Response.json({ balance: 42 });
	if (url === "https://hyper.charm.land/v1/provider/v3") {
		return Response.json({
			models: [
				{
					id: "fixture-model",
					name: "Refreshed fixture",
					pricing: { input: 2, output: 7, cache_create: 1 },
					context_window: 8192,
					default_max_tokens: 1024,
					reasoning: { thinking: "" },
					capabilities: { vision: true, audio: false },
				},
			],
		});
	}
	if (url === "https://hyper.charm.land/v1/chat/completions") {
		// Decode as Hyper does, so a body compressed wrongly fails here.
		const raw = Buffer.from(await request.arrayBuffer());
		const encoding = request.headers.get("Content-Encoding");
		const body = encoding === "br" ? brotliDecompressSync(raw) : encoding === "gzip" ? gunzipSync(raw) : raw;
		assert.equal(JSON.parse(body.toString()).model, "fixture-model");
		const chunk = {
			id: "fixture",
			object: "chat.completion.chunk",
			created: 1,
			model: "fixture-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "fixture response" }, finish_reason: "stop" }],
		};
		return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
			headers: {
				"Content-Type": "text/event-stream",
				"X-Prism-Model-Name": "GLM 5.3 Flash",
				"X-Prism-Model-Id": "glm-5.3-flash",
				"X-Prism-Model-Effort-Name": "High",
				"X-Prism-Model-Effort-Id": "high",
			},
		});
	}
	// Built-in catalogs are irrelevant; reject them without contacting a server.
	return new Response("No fixture for this URL", { status: 404 });
};
