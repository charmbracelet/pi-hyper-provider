import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";

const agentDir = mkdtempSync(path.join(tmpdir(), "pi-hyper-provider-test-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_OFFLINE;
delete process.env.HYPER_API_KEY;
delete process.env.HYPER_URL;
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => {
	throw new Error("Unexpected network request in provider tests");
};

after(() => {
	globalThis.fetch = originalFetch;
	rmSync(agentDir, { recursive: true, force: true });
});

test("Pi loads Hyper, persists refreshed models, restores offline, and retains them on failure", {
	timeout: 60_000,
}, async () => {
	const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
	const { createAgentSession, DefaultResourceLoader, keyHint, keyText, ModelRuntime, SessionManager } = await import(
		"@earendil-works/pi-coding-agent"
	);
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("hyper", async () => ({ type: "api_key", key: "fixture-api-key" }));
	const extensionPath = fileURLToPath(new URL("../src/index.ts", import.meta.url));

	async function load(sessionManager = SessionManager.create(agentDir, path.join(agentDir, "sessions"))) {
		const runtime = await ModelRuntime.create({
			credentials,
			modelsPath: path.join(agentDir, "models.json"),
			refreshOnCreate: false,
		});
		const loader = new DefaultResourceLoader({
			agentDir,
			cwd: agentDir,
			additionalExtensionPaths: [extensionPath],
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await createAgentSession({
			agentDir,
			cwd: agentDir,
			modelRuntime: runtime,
			resourceLoader: loader,
			sessionManager,
			noTools: "all",
		});
		assert.ok(runtime.getRegisteredNativeProvider("hyper"));
		return { runtime, session, sessionManager };
	}

	let requests = 0;
	let fail = false;
	globalThis.fetch = async (input, init) => {
		assert.equal(String(input), "https://hyper.charm.land/v1/provider/v3");
		assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer fixture-api-key");
		requests += 1;
		if (fail) return new Response("Unavailable", { status: 503 });
		return Response.json({
			models: [
				{
					id: "fixture-model",
					name: "Fixture model",
					pricing: { input: 2, output: 7, cache_create: 1, cache_hit: 0.5 },
					context_window: 8192,
					default_max_tokens: 1024,
					reasoning: { thinking: "" },
					capabilities: { vision: true, audio: false },
					max_attachments: 3,
				},
				{
					id: "fixture-toggleable",
					name: "Fixture toggleable",
					pricing: { input: 1, output: 1 },
					context_window: 8192,
					default_max_tokens: 1024,
					reasoning: {
						thinking: "toggleable",
						effort_levels: [
							{ value: "low", display: "Low" },
							{ value: "high", display: "High" },
						],
						default_effort_level: "high",
					},
					capabilities: { vision: false, audio: false },
				},
				{
					id: "fixture-none",
					name: "Fixture none",
					pricing: { input: 1, output: 1 },
					context_window: 8192,
					default_max_tokens: 1024,
					reasoning: {
						thinking: "toggleable",
						effort_levels: [
							{ value: "none", display: "None" },
							{ value: "medium", display: "Medium" },
						],
						default_effort_level: "medium",
					},
					capabilities: { vision: false, audio: false },
				},
				{
					id: "fixture-always",
					name: "Fixture always",
					pricing: { input: 1, output: 1 },
					context_window: 8192,
					default_max_tokens: 1024,
					reasoning: { thinking: "always" },
					capabilities: { vision: false, audio: false },
				},
			],
		});
	};
	const first = await load();
	try {
		assert.equal(requests, 0, "loading must not refresh over the network");
		const result = await first.runtime.refresh({ providers: ["hyper"], allowNetwork: true, force: true });
		assert.equal(result.errors.size, 0);
		assert.equal(requests, 1);
		const model = first.runtime.getModel("hyper", "fixture-model");
		assert.ok(model);
		assert.equal(model.contextWindow, 8192);
		assert.equal(model.maxTokens, 1024);
		assert.deepEqual(model.input, ["text", "image"]);
		assert.deepEqual(model.inputLimits, { images: { maxPerMessage: 3 } });
		assert.equal(model.reasoning, false);
		assert.deepEqual(
			{ cacheRead: model.cost.cacheRead, cacheWrite: model.cost.cacheWrite },
			{ cacheRead: 0.5, cacheWrite: 1 },
		);
		const toggleable = first.runtime.getModel("hyper", "fixture-toggleable");
		assert.ok(toggleable);
		assert.deepEqual(toggleable.input, ["text"]);
		assert.equal(toggleable.reasoning, true);
		assert.equal(toggleable.thinkingLevelMap?.off, null, "effort levels without none cannot turn thinking off");
		assert.equal(toggleable.thinkingLevelMap?.medium, null);
		assert.equal(toggleable.thinkingLevelMap?.high, "high");
		assert.equal(first.runtime.getModel("hyper", "fixture-none")?.thinkingLevelMap?.off, "none");
		const always = first.runtime.getModel("hyper", "fixture-always");
		assert.ok(always);
		assert.equal(always.reasoning, true);
		assert.equal(always.thinkingLevelMap?.off, null);
		assert.equal(always.thinkingLevelMap?.max, "max");
		assert.equal((await first.runtime.getAuth(model))?.auth.apiKey, "fixture-api-key");
		assert.equal(
			(await first.session.extensionRunner.createContext().modelRegistry.getProviderAuth("hyper"))?.auth.apiKey,
			"fixture-api-key",
		);

		const runner = first.session.extensionRunner;
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "fixture response" }],
			api: "openai-completions",
			provider: "hyper",
			model: "fixture-model",
			usage: {
				input: 1,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1,
		};
		const messageEntryId = first.sessionManager.appendMessage(message);
		const routes = () =>
			first.sessionManager
				.getEntries()
				.filter((entry) => entry.type === "custom")
				.filter((entry) => entry.customType === "hyper-prism-route");
		const ui = {
			...runner.createContext().ui,
			notify: () => {
				assert.fail("routing must use durable entries, not notifications");
			},
		};
		async function emitTurnEnd(turnIndex: number, assistantMessage: AssistantMessage): Promise<void> {
			const result = await runner.emitBoundary(
				{
					type: "turn_end",
					turnIndex,
					message: assistantMessage,
					toolResults: [],
					messageEntryId,
					toolResultEntryIds: [],
					outcome:
						assistantMessage.stopReason === "aborted"
							? "aborted"
							: assistantMessage.stopReason === "error"
								? "error"
								: "completed",
				},
				() => ({
					contextEntries: [],
					contextMessages: [],
					llmMessages: [],
					pendingMessages: [],
					canContinue: false,
				}),
			);
			assert.equal(result.valid, true);
			assert.equal(result.continue, false);
			for (const entry of result.entries) {
				if (entry.type !== "custom") assert.fail(`unexpected ${entry.type} boundary entry`);
				first.sessionManager.appendCustomEntry(entry.customType, entry.data);
			}
		}
		for (const mode of ["tui", "rpc", "print", "json"] as const) {
			runner.setUIContext(mode === "tui" || mode === "rpc" ? ui : undefined, mode);
			assert.equal(runner.createContext().hasUI, mode === "tui" || mode === "rpc");
			const start = routes().length;
			const responses: Record<string, string>[] = [
				{
					"x-prism-model-name": " GLM 5.3 Flash ",
					"x-prism-model-id": "glm-5.3-flash",
					"x-prism-model-effort-name": " High ",
					"x-prism-model-effort-id": "high",
				},
				{ "x-prism-model-name": "GLM 5.3 Flash" },
				{ "x-prism-model-id": "glm-5.3-flash", "x-prism-model-effort-id": "custom" },
				{
					"x-prism-model-name": "GLM 5.3 Flash",
					"x-prism-model-effort-name": "bad\nline",
					"x-prism-model-effort-id": "high",
				},
				{},
				{ "x-prism-model-effort-name": "High", "x-prism-model-effort-id": "high" },
				{ "x-prism-model-name": "  " },
				{ "x-prism-model-name": "bad\u001b[31m" },
				{ "x-prism-model-name": "bad\nline" },
				{ "x-prism-model-name": "bad\u202etext" },
				{ "x-prism-model-name": "x".repeat(201) },
			];
			for (const headers of responses) {
				await runner.emit({ type: "turn_start", turnIndex: 0, timestamp: 1 });
				const count = routes().length;
				await runner.emit({ type: "after_provider_response", status: 200, headers });
				await runner.emitMessageEnd({ type: "message_end", message });
				assert.equal(routes().length, count, "wait until the turn boundary");
				await emitTurnEnd(0, message);
			}
			assert.deepEqual(
				routes()
					.slice(start)
					.map((entry) => entry.data),
				[
					{ modelName: "GLM 5.3 Flash", modelId: "glm-5.3-flash", effortName: "High", effortId: "high" },
					{ modelName: "GLM 5.3 Flash", modelId: undefined, effortName: undefined, effortId: undefined },
					{ modelName: undefined, modelId: "glm-5.3-flash", effortName: undefined, effortId: "custom" },
					{ modelName: "GLM 5.3 Flash", modelId: undefined, effortName: undefined, effortId: "high" },
				],
				`${mode} routing entries`,
			);
			const count = routes().length;
			const headers = { "x-prism-model-name": "Do not display" };
			// Auxiliary responses outside a turn must not leak into the next one.
			await runner.emit({ type: "after_provider_response", status: 200, headers });
			await runner.emit({ type: "turn_start", turnIndex: 1, timestamp: 2 });
			await runner.emitMessageEnd({ type: "message_end", message });
			await runner.emit({ type: "after_provider_response", status: 200, headers });
			await emitTurnEnd(1, message);
			for (const stopReason of ["aborted", "error"] as const) {
				await runner.emit({ type: "turn_start", turnIndex: 2, timestamp: 3 });
				await runner.emit({ type: "after_provider_response", status: 200, headers });
				await runner.emitMessageEnd({ type: "message_end", message: { ...message, stopReason } });
				await emitTurnEnd(2, { ...message, stopReason });
			}
			await runner.emit({ type: "turn_start", turnIndex: 3, timestamp: 4 });
			await runner.emit({ type: "after_provider_response", status: 200, headers });
			await emitTurnEnd(3, { ...message, provider: "other" });
			await runner.emit({ type: "turn_start", turnIndex: 3, timestamp: 4 });
			await emitTurnEnd(3, message);
			assert.equal(routes().length, count, "discard auxiliary, cancelled, failed, and stale routes");
		}
	} finally {
		first.session.dispose();
	}

	const sessionFile = first.sessionManager.getSessionFile();
	assert.ok(sessionFile);
	const restored = await load(SessionManager.open(sessionFile));
	try {
		const entries = restored.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom")
			.filter((entry) => entry.customType === "hyper-prism-route");
		assert.equal(entries.length, 16, "routes survive reopening the JSONL session");
		assert.deepEqual(entries[0]?.data, {
			modelName: "GLM 5.3 Flash",
			modelId: "glm-5.3-flash",
			effortName: "High",
			effortId: "high",
		});
		assert.deepEqual(
			restored.sessionManager.buildSessionContext().messages.map((message) => message.role),
			["assistant"],
			"routing entries never enter model context",
		);
		const renderer = restored.session.extensionRunner.getEntryRenderer("hyper-prism-route");
		assert.ok(renderer);
		const { getThemeByName } = await import(
			"../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js"
		);
		for (const themeName of ["dark", "light"]) {
			const theme = getThemeByName(themeName);
			assert.ok(theme);
			const savedEntry = entries[0];
			assert.ok(savedEntry);
			for (const data of [
				null,
				{ modelName: 42 },
				{ modelName: "bad\u001b[31m" },
				{ modelId: "bad\nline" },
				{ effortName: "High", effortId: "high" },
			]) {
				assert.equal(
					renderer({ ...savedEntry, data }, { expanded: false, keyHint, keyText }, theme),
					undefined,
					"reject unsafe saved labels",
				);
			}
			// Saved entry data is untyped JSON, as the renderer receives it.
			const labels: (readonly [data: unknown, label: string])[] = [
				[entries[0]?.data, "GLM 5.3 Flash (High)"],
				[entries[1]?.data, "GLM 5.3 Flash"],
				// Hyper serves an unnamed effort at the model's default, so its ID never shows.
				[entries[2]?.data, "glm-5.3-flash"],
				[entries[3]?.data, "GLM 5.3 Flash"],
				[{ modelId: "glm-5.3-flash", effortName: 42 }, "glm-5.3-flash"],
				// Routes saved before Hyper reported efforts.
				[{ modelName: "GLM 5.3 Flash", modelId: "glm-5.3-flash" }, "GLM 5.3 Flash"],
			];
			for (const [data, label] of labels) {
				assert.ok(data);
				const component = renderer({ ...savedEntry, data }, { expanded: false, keyHint, keyText }, theme);
				assert.ok(component);
				assert.ok(
					component
						.render(80)
						.join("\n")
						.includes(`${theme.fg("muted", "Prism")} ${theme.fg("dim", "→")} ${theme.fg("muted", label)}`),
				);
			}
		}
		await restored.runtime.refresh({ providers: ["hyper"], allowNetwork: false });
		assert.equal(requests, 1, "offline restoration must not fetch");
		assert.equal(restored.runtime.getModel("hyper", "fixture-model")?.name, "Fixture model");
		const restoredToggleable = restored.runtime.getModel("hyper", "fixture-toggleable");
		assert.ok(restoredToggleable && "hyperDefaultThinkingLevel" in restoredToggleable);
		assert.equal(restoredToggleable.hyperDefaultThinkingLevel, "high", "Hyper's default survives Pi's catalog cache");
		// Pi alone would carry the current off level over and clamp it up to low.
		assert.equal(restored.session.thinkingLevel, "off");
		await restored.session.setModel(restoredToggleable);
		assert.equal(restored.session.thinkingLevel, "high");
		const restoredModel = restored.runtime.getModel("hyper", "fixture-model");
		assert.ok(restoredModel);
		restored.session.settingsManager.setModelThinkingLevel("hyper", "fixture-toggleable", "low");
		await restored.session.setModel(restoredModel);
		await restored.session.setModel(restoredToggleable);
		assert.equal(restored.session.thinkingLevel, "low", "a per-model setting beats Hyper's default");
		restored.session.settingsManager.removeModelThinkingLevel("hyper", "fixture-toggleable");
		restored.session.settingsManager.setDefaultThinkingLevel("minimal");
		await restored.session.setModel(restoredModel);
		await restored.session.setModel(restoredToggleable);
		assert.equal(restored.session.thinkingLevel, "low", "a global default beats Hyper's default");
		fail = true;
		const failed = await restored.runtime.refresh({ providers: ["hyper"], allowNetwork: true, force: true });
		assert.ok(failed.errors.has("hyper"));
		assert.ok(requests > 1);
		assert.equal(restored.runtime.getModel("hyper", "fixture-model")?.contextWindow, 8192);

		await credentials.modify("hyper", async () => ({
			type: "oauth",
			access: "fixture-oauth-access",
			refresh: "fixture-oauth-refresh",
			expires: Date.now() + 3_600_000,
		}));
		assert.equal((await restored.runtime.getAuth("hyper"))?.auth.apiKey, "fixture-oauth-access");
		const restoredRegistry = restored.session.extensionRunner.createContext().modelRegistry;
		assert.equal((await restoredRegistry.getProviderAuth("hyper"))?.auth.apiKey, "fixture-oauth-access");
		await credentials.delete("hyper");
		assert.equal(await restoredRegistry.getProviderAuth("hyper"), undefined);
		assert.equal(await restoredRegistry.getProviderAuth("unknown-provider"), undefined);
		process.env.HYPER_API_KEY = "fixture-environment-key";
		assert.equal((await restored.runtime.getAuth("hyper"))?.auth.apiKey, "fixture-environment-key");
		assert.equal((await restoredRegistry.getProviderAuth("hyper"))?.auth.apiKey, "fixture-environment-key");

		const cli = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/cli.js", import.meta.url));
		const mockHttp = fileURLToPath(new URL("./mock-http.ts", import.meta.url));
		const requestLog = path.join(agentDir, "requests.log");
		// TUI refresh needs an interactive check: Pi's startup benchmark only
		// calls init(), while catalog refresh starts in run().
		for (const mode of ["print", "json", "rpc"]) {
			writeFileSync(requestLog, "");
			const args = [
				"--import",
				mockHttp,
				cli,
				"--no-session",
				"--no-tools",
				"--no-skills",
				"--no-prompt-templates",
				"--no-themes",
				"--model",
				"hyper/fixture-model",
				"-e",
				extensionPath,
			];
			if (mode === "print") args.push("--print", "fixture prompt");
			if (mode === "json") args.push("--mode", "json", "fixture prompt");
			if (mode === "rpc") args.push("--mode", "rpc");
			const child = spawnSync(process.execPath, args, {
				cwd: agentDir,
				env: {
					PATH: process.env.PATH,
					HOME: agentDir,
					PI_CODING_AGENT_DIR: agentDir,
					HYPER_API_KEY: "fixture-api-key",
					HYPER_TEST_REQUEST_LOG: requestLog,
				},
				input: mode === "rpc" ? '{"type":"get_state"}\n' : "",
				encoding: "utf8",
				timeout: 10_000,
			});
			assert.equal(child.error, undefined, `${mode}: ${child.error}\n${child.stdout}\n${child.stderr}`);
			assert.equal(child.status, 0, `${mode}: ${child.stderr}`);
			const requests = readFileSync(requestLog, "utf8")
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => {
					const [url, authorization, sessionAffinity, contentEncoding] = line.split("\t");
					assert.ok(url);
					return { url, authorization, sessionAffinity, contentEncoding };
				});
			assert.equal(
				requests.some((request) => request.url.includes("/v1/provider")),
				mode === "rpc",
				`${mode} catalog policy`,
			);
			for (const request of requests.filter((entry) => entry.url.startsWith("https://hyper.charm.land/v1/"))) {
				assert.equal(request.authorization, "Bearer fixture-api-key", `${mode}: ${request.url}`);
			}
			if (mode === "print" || mode === "json") {
				const completion = requests.find((request) => request.url === "https://hyper.charm.land/v1/chat/completions");
				assert.ok(completion?.sessionAffinity, `${mode}: Hyper needs x-session-affinity to pin sessions`);
				assert.equal(completion.contentEncoding, "br", `${mode}: Pi sends Hyper compressed bodies`);
				if (mode === "json") {
					const sessionEvent: unknown = JSON.parse(child.stdout.split("\n")[0] ?? "");
					assert.ok(typeof sessionEvent === "object");
					assert.ok(sessionEvent !== null);
					assert.ok("id" in sessionEvent);
					assert.equal(completion.sessionAffinity, sessionEvent.id);
				}
				assert.ok(child.stdout.includes("fixture response"), child.stdout);
				assert.equal(child.stdout.includes("Prism →"), false);
				assert.equal(child.stderr.includes("Prism →"), false);
			}
			if (mode === "json") {
				const assistantMessageEnd = child.stdout.indexOf('{"type":"message_end","message":{"role":"assistant"');
				const prismEntry = child.stdout.indexOf('"customType":"hyper-prism-route"');
				assert.ok(assistantMessageEnd >= 0, child.stdout);
				assert.ok(prismEntry > assistantMessageEnd, child.stdout);
				assert.ok(child.stdout.includes('"effortName":"High","effortId":"high"'), child.stdout);
			}
			if (mode === "rpc") assert.ok(child.stdout.includes('"command":"get_state"'), child.stdout);
		}
	} finally {
		delete process.env.HYPER_API_KEY;
		restored.session.dispose();
	}
});
