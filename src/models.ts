import type { Model, ModelThinkingLevel, ThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { type Static, Type } from "typebox";
import { Compile } from "typebox/compile";
import { fetchJson } from "./http.js";
import { HYPER_API_BASE_URL, HYPER_USER_AGENT, hyperJsonHeaders, PROVIDER_NAME } from "./hyper.js";
import { parseSchema } from "./schema.js";
import { type HyperModelDefaults, MODEL_THINKING_LEVELS } from "./thinking-default.js";

const MODEL_FETCH_TIMEOUT_MS = 3_000;

const PI_THINKING_LEVELS = [
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ThinkingLevel[];
// Hyper models without reasoning levels are on/off-only. Use Pi's max level as
// the single representative "on" state (boolean on means maximum effort); the
// deepseek compat switch we turn on later ends up dropping efforts and
// translating off as disabled and any other level as enabled.
const ON_OFF_THINKING_LEVEL_MAP: ThinkingLevelMap = {
	off: "off",
	minimal: null,
	low: null,
	medium: null,
	high: null,
	xhigh: null,
	max: "max",
};

// Mirrors catwalk v3's Model as served by Hyper's /provider/v3. Catwalk omits
// zero cache prices, empty effort levels, and a zero max_attachments.
const ProviderModelSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		name: Type.String({ minLength: 1 }),
		pricing: Type.Object(
			{
				input: Type.Number({ minimum: 0 }),
				output: Type.Number({ minimum: 0 }),
				cache_create: Type.Optional(Type.Number({ minimum: 0 })),
				cache_hit: Type.Optional(Type.Number({ minimum: 0 })),
			},
			{ additionalProperties: true },
		),
		context_window: Type.Integer({ minimum: 1 }),
		default_max_tokens: Type.Integer({ minimum: 1 }),
		reasoning: Type.Object(
			{
				// Empty means Hyper leaves thinking to the upstream, as with Prism's
				// router. Like "never", it gets no Pi thinking controls, so requests
				// carry no thinking fields and the upstream default applies.
				thinking: Type.Union([
					Type.Literal("always"),
					Type.Literal("never"),
					Type.Literal("toggleable"),
					Type.Literal(""),
				]),
				effort_levels: Type.Optional(
					Type.Array(Type.Object({ value: Type.String({ minLength: 1 }) }, { additionalProperties: true }), {
						minItems: 1,
					}),
				),
				default_effort_level: Type.Optional(Type.String({ minLength: 1 })),
			},
			{ additionalProperties: true },
		),
		capabilities: Type.Object({ vision: Type.Boolean() }, { additionalProperties: true }),
		max_attachments: Type.Optional(Type.Integer({ minimum: 1 })),
	},
	{ additionalProperties: true },
);

const ProviderPayloadSchema = Type.Object(
	{
		models: Type.Array(ProviderModelSchema, { minItems: 1 }),
	},
	{ additionalProperties: true },
);
const ProviderPayloadValidator = Compile(ProviderPayloadSchema);

type ProviderModel = Static<typeof ProviderModelSchema>;

function toProviderModel(model: ProviderModel): Model<"openai-completions"> & HyperModelDefaults {
	const vision = model.capabilities.vision;
	const thinking = model.reasoning.thinking;
	const reasoningLevels = model.reasoning.effort_levels?.map((level) => level.value) ?? [];
	const supportsReasoningEffort = reasoningLevels.length > 0;
	const thinkingLevelMap =
		thinking === "always" || thinking === "toggleable" ? buildThinkingLevelMap(thinking, reasoningLevels) : undefined;

	return {
		id: model.id,
		name: model.name,
		api: "openai-completions",
		provider: PROVIDER_NAME,
		baseUrl: HYPER_API_BASE_URL,
		headers: { "User-Agent": HYPER_USER_AGENT },
		reasoning: thinkingLevelMap !== undefined,
		thinkingLevelMap,
		hyperDefaultThinkingLevel: defaultThinkingLevel(thinkingLevelMap, model.reasoning.default_effort_level),
		input: vision ? ["text", "image"] : ["text"],
		inputLimits:
			vision && model.max_attachments !== undefined ? { images: { maxPerMessage: model.max_attachments } } : undefined,
		cost: {
			input: model.pricing.input,
			output: model.pricing.output,
			cacheRead: model.pricing.cache_hit ?? 0,
			cacheWrite: model.pricing.cache_create ?? 0,
		},
		contextWindow: model.context_window,
		maxTokens: model.default_max_tokens,
		compat: {
			supportsStore: false,
			supportsReasoningEffort,
			thinkingFormat: "deepseek",
			maxTokensField: "max_tokens",
			// Hyper keys provider pinning and upstream prompt caches on x-session-affinity.
			sendSessionAffinityHeaders: true,
			sessionAffinityFormat: "openai-nosession",
		},
	};
}

// Pi levels are the map's keys; pick the one that sends Hyper's default effort.
function defaultThinkingLevel(
	map: ThinkingLevelMap | undefined,
	effort: string | undefined,
): ModelThinkingLevel | undefined {
	if (map === undefined || effort === undefined) return undefined;
	return MODEL_THINKING_LEVELS.find((level) => map[level] === effort);
}

function buildThinkingLevelMap(thinking: "always" | "toggleable", levels: string[]): ThinkingLevelMap {
	// Like Crush, treat effort levels as the complete set of choices: a model
	// with levels turns thinking off only when Hyper lists a disabled level.
	// Toggleable models without levels switch thinking on and off instead.
	if (levels.length === 0)
		return thinking === "toggleable" ? ON_OFF_THINKING_LEVEL_MAP : { ...ON_OFF_THINKING_LEVEL_MAP, off: null };
	const availableLevels = new Set<string>(levels);
	const result: ThinkingLevelMap = {
		off: thinking === "toggleable" ? (levels.find((level) => level === "off" || level === "none") ?? null) : null,
	};
	for (const level of PI_THINKING_LEVELS) {
		result[level] = availableLevels.has(level) ? level : null;
	}
	return result;
}

export async function fetchHyperModels({
	signal,
	token,
}: {
	signal: AbortSignal;
	token: string | undefined;
}): Promise<(Model<"openai-completions"> & HyperModelDefaults)[]> {
	const payload = await fetchJson(`${HYPER_API_BASE_URL}/provider/v3`, {
		headers: token ? hyperJsonHeaders({ Authorization: `Bearer ${token}` }) : undefined,
		signal,
		timeoutMs: MODEL_FETCH_TIMEOUT_MS,
	});
	const provider = parseSchema(ProviderPayloadValidator, payload, "Hyper /provider/v3 response");
	return provider.models.map(toProviderModel);
}
