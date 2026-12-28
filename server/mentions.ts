const CALL = /(?<![\w@./-])@([a-z][a-z0-9_-]*)(\/|\.\w)?/gi;

function calls(text: string) {
  const prose = text.replace(/```[\s\S]*?(```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
  return [...prose.matchAll(CALL)].map((match) => ({
    name: match[1].toLowerCase().replace(/[-_]+$/, ""),
    suffixed: Boolean(match[2]),
  }));
}

/** Who a post of ours woke, split the way the graph draws it: by name, or through `@all`. */
export function storedMentions(post: { text: string; kind?: string; mentions: string[] }) {
  // Briefs and automatic posts wake only the member they are for, whatever their text says.
  const called = new Set(post.kind ? [] : calls(post.text).map((call) => call.name));
  const all = called.has("all");
  return { all, mentions: all ? post.mentions.filter((name) => called.has(name)) : post.mentions };
}

/**
 * Finds `@name` in a post. Code is skipped, and so are `@scope/package`, `@decorator.attr`, and
 * mail addresses, unless the name belongs to a member.
 */
export function parseMentions(text: string, author: string, members: string[]) {
  const mentions = new Set<string>();
  const unknown = new Set<string>();
  for (const { name, suffixed } of calls(text)) {
    if (name === "all") for (const member of members) mentions.add(member);
    else if (members.includes(name)) mentions.add(name);
    else if (!suffixed) unknown.add(name);
  }
  mentions.delete(author);
  return { mentions: [...mentions], unknown: [...unknown] };
}
