import { splitKnownThinkingSuffix, type ModelInfo } from "../../shared/model-info.ts";

const BASE = /^(openai(?:-codex)?)(?:--[a-z][a-z0-9-]{0,19})?$/;
const PROFILE = /^openai(?:-codex)?--[a-z][a-z0-9-]{0,19}$/;

/** The pinned account has no available registry entry for this model. */
export class OpenAIAccountUnavailableError extends Error {}

/** The Pi accounts extension owns credentials; we only choose its provider id. */
export function namedOpenAIModel(reference: string | undefined): { provider: string; id: string } | undefined {
	if (!reference) return undefined;
	const { baseModel } = splitKnownThinkingSuffix(reference);
	const slash = baseModel.indexOf("/");
	const provider = slash < 0 ? "" : baseModel.slice(0, slash);
	return PROFILE.test(provider) ? { provider, id: baseModel.slice(slash + 1) } : undefined;
}

export function pinOpenAIAccountModel(
	model: string | undefined,
	account: string | undefined,
	available: readonly ModelInfo[] | undefined,
	preferredProvider?: string,
): string | undefined {
	if (!model || !account) return model;
	if (!/^[a-z][a-z0-9-]{0,19}$/.test(account)) throw new Error("Invalid openai-account profile label.");
	const { baseModel, thinkingSuffix } = splitKnownThinkingSuffix(model);
	const qualified = /^(openai(?:-codex)?(?:--[a-z][a-z0-9-]{0,19})?)[\/.:](.+)$/.exec(baseModel);
	let family = qualified ? BASE.exec(qualified[1]!)?.[1] : undefined;
	let id = qualified?.[2] ?? baseModel;
	if (!qualified) {
		if (baseModel.includes("/")) return model; // other provider or namespaced model id
		const matches = (available ?? []).filter(entry => entry.id === baseModel);
		const preferred = matches.find(entry => entry.provider === preferredProvider);
		if (preferred && !BASE.test(preferred.provider)) return model;
		const openaiMatches = matches.filter(entry => BASE.test(entry.provider));
		if (!openaiMatches.length) {
			if (matches.length || !/^gpt[-.]/i.test(baseModel)) return model;
			family = BASE.exec(preferredProvider ?? "")?.[1] ?? "openai";
		} else {
			if (!preferred && matches.some(entry => !BASE.test(entry.provider))) {
				throw new Error(`Ambiguous OpenAI account model '${baseModel}'; qualify with openai/ or openai-codex/.`);
			}
			const preferredFamily = BASE.exec(preferredProvider ?? "")?.[1];
			const exactProfileFamilies = [...new Set(openaiMatches.filter(entry => entry.provider.endsWith("--" + account)).map(entry => BASE.exec(entry.provider)![1]!))];
			const families = [...new Set(openaiMatches.map(entry => BASE.exec(entry.provider)![1]!))];
			family = preferredFamily ?? (exactProfileFamilies.length === 1 ? exactProfileFamilies[0] : families.length === 1 ? families[0] : undefined);
			if (!family) throw new Error(`Ambiguous OpenAI account model '${baseModel}'; qualify with openai/ or openai-codex/.`);
		}
	}
	if (!family) return model;
	const provider = `${family}--${account}`;
	const target = available?.find(entry => entry.provider === provider && entry.id === id);
	if (!target) throw new OpenAIAccountUnavailableError(`OpenAI profile '${account}' is not logged in or model '${id}' is unavailable for '${provider}'. Use /accounts and /login ${provider}; rate-limit fallback only covers accounts that are logged in.`);
	return target.fullId + thinkingSuffix;
}
