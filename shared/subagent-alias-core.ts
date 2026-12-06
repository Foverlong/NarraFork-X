const SUBAGENT_ALIAS_TRAIT_PREFIX = "subagent-alias:";
export function slugifyTaskAlias(text: string): string {
	return text
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 40);
}

/** Column value for `narrators.title_slug`. Empty slug is stored as null. */
export function storedTitleSlug(title: string | null | undefined): string | null {
	if (!title) return null;
	return slugifyTaskAlias(title) || null;
}

export function getPersistedAliasTraits(traits: unknown): string[] {
	return Array.isArray(traits)
		? traits.filter(
				(trait): trait is string =>
					typeof trait === "string" && trait.startsWith(SUBAGENT_ALIAS_TRAIT_PREFIX),
			)
		: [];
}

export function getPersistedSubagentAliases(traits: unknown): string[] {
	return getPersistedAliasTraits(traits)
		.map((trait) => trait.slice(SUBAGENT_ALIAS_TRAIT_PREFIX.length))
		.filter(Boolean);
}
