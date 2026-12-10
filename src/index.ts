import { createProvider, envApiKeyAuth, lazyOAuth, type OAuthAuth } from "@earendil-works/pi-ai";
// Pi's extension loader doesn't virtualize lazy API implementation subpaths yet
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { compressRequests } from "./compression.js";
import type { CreditStatusRuntime } from "./credits.js";
import { HYPER_API_BASE_URL, PROVIDER_DISPLAY_NAME, PROVIDER_NAME } from "./hyper.js";
import { createNotifier } from "./notify.js";
import { applyHyperDefaultThinkingLevel, applyHyperDefaultThinkingLevelAtStart } from "./thinking-default.js";

type CreditStatusState =
	| { kind: "idle" }
	| { kind: "loading"; operation: Promise<CreditStatusRuntime> }
	| { kind: "ready"; runtime: CreditStatusRuntime }
	| { kind: "disposed" };

type PendingCreditStatusRefresh = {
	ctx: ExtensionContext;
	model: ExtensionContext["model"];
};

// What Prism reports about the model that served a turn. Hyper sends each
// field in its own header and omits any it doesn't know, so an ID can arrive
// without its name, and an effort only when the router chose one.
type PrismRoute = {
	modelName: string | undefined;
	modelId: string | undefined;
	effortName: string | undefined;
	effortId: string | undefined;
};

// Parses one label from a response header or a saved route. Both are
// untrusted, and a label reaches the terminal, so it must be one short line.
function prismLabel(value: unknown): string | undefined {
	return typeof value === "string" &&
		value.trim() !== "" &&
		value.length <= 200 &&
		!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
		? value.trim()
		: undefined;
}

function prismRouteFromHeaders(headers: Record<string, string>): PrismRoute | undefined {
	const modelName = prismLabel(headers["x-prism-model-name"]);
	const modelId = prismLabel(headers["x-prism-model-id"]);
	// Hyper sends an effort only beside a routed model, so none is lost here.
	if (modelName === undefined && modelId === undefined) return undefined;
	return {
		modelName,
		modelId,
		effortName: prismLabel(headers["x-prism-model-effort-name"]),
		effortId: prismLabel(headers["x-prism-model-effort-id"]),
	};
}

// A saved route may predate a field, or someone may have edited the session
// file, so any field can be missing or hold any value.
function prismRouteFromEntry(data: { readonly [K in keyof PrismRoute]?: unknown }): PrismRoute {
	return {
		modelName: prismLabel(data.modelName),
		modelId: prismLabel(data.modelId),
		effortName: prismLabel(data.effortName),
		effortId: prismLabel(data.effortId),
	};
}

function prismRouteLabel(route: PrismRoute): string | undefined {
	const model = route.modelName ?? route.modelId;
	if (model === undefined) return undefined;
	// Hyper names an effort only when the routed model defines that level. A
	// bare ID can be a level Hyper replaced with the model's default, so the ID
	// never labels the route.
	return route.effortName === undefined ? model : `${model} (${route.effortName})`;
}

export default function (pi: ExtensionAPI) {
	const notifier = createNotifier();
	let creditStatusState: CreditStatusState = { kind: "idle" };
	let pendingCreditStatusRefresh: PendingCreditStatusRefresh | undefined;
	let creditStatusRefreshWork: ReturnType<typeof setImmediate> | undefined;
	let collectingPrismRoute = false;
	let prismRoute: PrismRoute | undefined;

	pi.registerEntryRenderer("hyper-prism-route", (entry, _options, theme) => {
		const data = entry.data;
		if (typeof data !== "object" || data === null) return;
		const label = prismRouteLabel(prismRouteFromEntry(data));
		if (label) {
			return new Text(`${theme.fg("muted", "Prism")} ${theme.fg("dim", "→")} ${theme.fg("muted", label)}`, 0, 0);
		}
	});

	function loadCreditStatus(): Promise<CreditStatusRuntime> {
		if (creditStatusState.kind === "ready") return Promise.resolve(creditStatusState.runtime);
		if (creditStatusState.kind === "loading") return creditStatusState.operation;
		if (creditStatusState.kind === "disposed") {
			return Promise.reject(new Error("Hyper status support was disposed"));
		}

		const operation = import("./credits.js").then(({ createCreditStatusRuntime }) => {
			const runtime = createCreditStatusRuntime(notifier.warn);
			if (creditStatusState.kind === "disposed") {
				runtime.dispose();
				return runtime;
			}
			creditStatusState = { kind: "ready", runtime };
			return runtime;
		});
		creditStatusState = { kind: "loading", operation };
		void operation.catch(() => {
			if (creditStatusState.kind === "loading" && creditStatusState.operation === operation) {
				creditStatusState = { kind: "idle" };
			}
		});
		return operation;
	}

	function schedulePendingCreditStatusRefresh(): void {
		if (!pendingCreditStatusRefresh || creditStatusRefreshWork !== undefined) return;

		// Jiti evaluates transformed modules synchronously once import starts. A
		// macrotask lets Pi finish its awaited lifecycle dispatch before that work.
		const scheduled = setImmediate(() => {
			void loadCreditStatus()
				.then((runtime) => {
					if (creditStatusRefreshWork !== scheduled) return;
					const refresh = pendingCreditStatusRefresh;
					pendingCreditStatusRefresh = undefined;
					creditStatusRefreshWork = undefined;
					if (refresh) {
						void runtime.refresh(refresh.ctx, refresh.model).catch((error: unknown) => {
							if (creditStatusState.kind !== "disposed") {
								notifier.warn(`Unable to refresh Hyper status: ${String(error)}`);
							}
						});
					}
				})
				.catch((error: unknown) => {
					if (creditStatusRefreshWork === scheduled && creditStatusState.kind !== "disposed") {
						pendingCreditStatusRefresh = undefined;
						notifier.warn(`Unable to load Hyper status support: ${String(error)}`);
					}
				})
				.finally(() => {
					if (creditStatusRefreshWork !== scheduled) return;
					creditStatusRefreshWork = undefined;
					schedulePendingCreditStatusRefresh();
				});
		});
		creditStatusRefreshWork = scheduled;
	}

	function scheduleCreditStatusRefresh(ctx: ExtensionContext, model: ExtensionContext["model"]): void {
		pendingCreditStatusRefresh = { ctx, model };
		schedulePendingCreditStatusRefresh();
	}

	function deactivateCreditStatus(ctx: ExtensionContext, model: ExtensionContext["model"]): void {
		pendingCreditStatusRefresh = undefined;
		if (creditStatusRefreshWork !== undefined) {
			clearImmediate(creditStatusRefreshWork);
			creditStatusRefreshWork = undefined;
		}
		if (creditStatusState.kind === "ready") {
			void creditStatusState.runtime.refresh(ctx, model);
		}
		ctx.ui.setStatus(PROVIDER_NAME, undefined);
	}

	pi.on("session_start", (event, ctx) => {
		notifier.activate(ctx);
		if (event.reason === "startup" || event.reason === "new") applyHyperDefaultThinkingLevelAtStart(pi, ctx);
		if (!ctx.hasUI) return;
		if (ctx.model?.provider !== PROVIDER_NAME) {
			deactivateCreditStatus(ctx, ctx.model);
			return;
		}
		scheduleCreditStatusRefresh(ctx, ctx.model);
	});

	pi.on("turn_start", () => {
		collectingPrismRoute = true;
		prismRoute = undefined;
	});

	pi.on("after_provider_response", (event) => {
		if (!collectingPrismRoute) return;
		// Pi fires this for each HTTP response of the assistant request, errors
		// and retried attempts included. Each one replaces the route, so the
		// response that served the message wins.
		prismRoute = prismRouteFromHeaders(event.headers);
	});

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") collectingPrismRoute = false;
	});

	pi.on("turn_end", (event) => {
		const route = prismRoute;
		prismRoute = undefined;
		collectingPrismRoute = false;
		if (
			event.message.role !== "assistant" ||
			event.message.provider !== PROVIDER_NAME ||
			event.message.stopReason === "error" ||
			event.message.stopReason === "aborted"
		)
			return;
		if (route) {
			return {
				entries: [...event.entries, { type: "custom", customType: "hyper-prism-route", data: route }],
			};
		}
	});

	pi.registerProvider(
		createProvider({
			id: PROVIDER_NAME,
			name: PROVIDER_DISPLAY_NAME,
			baseUrl: HYPER_API_BASE_URL,
			auth: {
				apiKey: envApiKeyAuth("Hyper API key", ["HYPER_API_KEY"]),
				oauth: lazyOAuth({
					name: PROVIDER_DISPLAY_NAME,
					load: async () => {
						const { loginHyper, refreshHyperToken } = await import("./oauth.js");
						return {
							name: PROVIDER_DISPLAY_NAME,
							login: loginHyper,
							refresh: refreshHyperToken,
							toAuth: async (credential) => ({ apiKey: credential.access }),
						} satisfies OAuthAuth;
					},
				}),
			},
			models: [],
			fetchModels: async ({ credential, signal }) => {
				const token = credential?.type === "oauth" ? credential.access : credential?.key;
				const { fetchHyperModels } = await import("./models.js");
				return fetchHyperModels({ signal, token });
			},
			api: compressRequests(openAICompletionsApi()),
		}),
	);

	pi.registerCommand("hyper-status", {
		description: "Configure the Charm Hyper footer status",
		handler: async (args, ctx) => {
			try {
				const runtime = await loadCreditStatus();
				if (creditStatusState.kind === "disposed") return;
				await runtime.handleCommand(args, ctx);
			} catch (error) {
				if (creditStatusState.kind === "disposed") return;
				ctx.ui.notify(`Unable to load Hyper status support: ${String(error)}`, "warning");
			}
		},
	});

	pi.on("model_select", (event, ctx) => {
		applyHyperDefaultThinkingLevel(pi, ctx, event.model);
		if (!ctx.hasUI) return;
		if (event.model.provider !== PROVIDER_NAME) {
			deactivateCreditStatus(ctx, event.model);
			return;
		}
		scheduleCreditStatusRefresh(ctx, event.model);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (creditStatusState.kind === "disposed" || !ctx.hasUI || ctx.model?.provider !== PROVIDER_NAME) return;
		scheduleCreditStatusRefresh(ctx, ctx.model);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		pendingCreditStatusRefresh = undefined;
		if (creditStatusRefreshWork !== undefined) clearImmediate(creditStatusRefreshWork);
		creditStatusRefreshWork = undefined;
		if (creditStatusState.kind === "ready") creditStatusState.runtime.dispose();
		creditStatusState = { kind: "disposed" };
		if (ctx.hasUI) ctx.ui.setStatus(PROVIDER_NAME, undefined);
	});
}
