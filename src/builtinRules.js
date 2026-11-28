/**
 * Rules this plugin ships with.
 *
 * Scope is deliberately one rule for now (2026-11-29): the point of this round is that the
 * link, the ledger reference and the tests work end to end. Adding a dozen rows of data after
 * that is mechanical; doing it first would have hidden whether the machinery is right.
 *
 * `reason` is a locale key, not a sentence: a builtin's wording has to follow the panel's
 * language, and a Chinese string baked into code would be shown verbatim to an English panel.
 * `id` is what the ledger records (`builtin:<id>:<hash>`) — renaming one splits the history,
 * which is correct: the old rows keep pointing at the rule they were decided by.
 *
 * NOT here, on purpose: `tool_activate`. It changes which tools the session can call, and that
 * is a capability change, not a read — it stays a human decision.
 */
export const BUILTIN_RULES = Object.freeze([
	Object.freeze({
		id: 'listPlugins',
		match: Object.freeze({
			tools: Object.freeze(['plugin_manager']),
			params: Object.freeze({ action: Object.freeze(['list_plugins']) }),
		}),
		action: 'allow',
		reason: 'builtin.listPlugins',
	}),
]);

/** The shape `matchRule` expects: a plain object with array fields. */
export function asRule(spec) {
	return {
		tools: [...(spec?.match?.tools ?? [])],
		params: JSON.parse(JSON.stringify(spec?.match?.params ?? {})),
		action: String(spec?.action ?? ''),
		reason: String(spec?.reason ?? ''),
		builtinId: String(spec?.id ?? ''),
	};
}

/** Every builtin as a matched-shaped rule, ready to be considered alongside user rules. */
export function builtinRules() {
	return BUILTIN_RULES.map(asRule);
}
