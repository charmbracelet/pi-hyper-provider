import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDER_NAME } from "./hyper.js";

export const MODEL_THINKING_LEVELS = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const satisfies readonly ModelThinkingLevel[];

// Pi's Model has no default thinking level, so Hyper models carry their own.
// Pi persists fetched models with a plain JSON round trip, which keeps the
// field across restarts; if Pi ever drops it, Pi's own default applies.
export type HyperModelDefaults = { hyperDefaultThinkingLevel?: ModelThinkingLevel };

function parseThinkingLevel(value: unknown): ModelThinkingLevel | undefined {
	return MODEL_THINKING_LEVELS.find((level) => level === value);
}

function hyperDefaultThinkingLevel(model: Model<string>): ModelThinkingLevel | undefined {
	return "hyperDefaultThinkingLevel" in model ? parseThinkingLevel(model.hyperDefaultThinkingLevel) : undefined;
}

// `--thinking` and `--model <ref>:<level>` set the startup level explicitly,
// and extensions cannot see either, so read them from Pi's own argv.
function cliSetsThinkingLevel(argv: readonly string[]): boolean {
	return argv.some(
		(arg, index) =>
			arg === "--thinking" ||
			(argv[index - 1] === "--model" && parseThinkingLevel(arg.slice(arg.lastIndexOf(":") + 1)) !== undefined),
	);
}

/**
 * Applies Hyper's default effort unless the user chose a level for this
 * model: no scoped-model pin, no per-model setting, and no global default.
 * On a model switch this deliberately replaces the level Pi would carry over
 * from the previous model, so each Hyper model starts at its intended effort.
 */
export function applyHyperDefaultThinkingLevel(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	model: Model<string> | undefined,
): void {
	if (model?.provider !== PROVIDER_NAME) return;
	const level = hyperDefaultThinkingLevel(model);
	if (level === undefined) return;
	if (
		ctx.scopedModels.some(
			(scoped) =>
				scoped.model.id === model.id && scoped.model.provider === model.provider && scoped.thinkingLevel !== undefined,
		)
	) {
		return;
	}
	const settings = pi.getSettings();
	if (settings.defaultThinkingLevel !== undefined) return;
	if (settings.modelThinkingLevels?.[`${model.provider}/${model.id}`] !== undefined) return;
	if (pi.getThinkingLevel() !== level) pi.setThinkingLevel(level);
}

/** Applies the default to a freshly started session, but never to a resumed one or over CLI flags. */
export function applyHyperDefaultThinkingLevelAtStart(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (cliSetsThinkingLevel(process.argv)) return;
	if (ctx.sessionManager.getEntries().some((entry) => entry.type === "message")) return;
	applyHyperDefaultThinkingLevel(pi, ctx, ctx.model);
}
