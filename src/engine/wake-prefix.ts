export function normalizeWakePrefixes(prefixes?: readonly string[]): string[] {
  const unique = new Set<string>();
  if (Array.isArray(prefixes)) {
    for (const prefix of prefixes) {
      if (typeof prefix !== 'string') continue;
      const trimmed = prefix.trim();
      if (trimmed) unique.add(trimmed);
    }
  }
  return unique.size > 0 ? [...unique].sort((a, b) => b.length - a.length) : ['/'];
}

export function matchCommandPrefix(
  text: string,
  prefixes?: readonly string[],
): { prefix: string; rest: string } | undefined {
  const input = text.trimStart();
  const prefix = normalizeWakePrefixes(prefixes).find((candidate) => input.startsWith(candidate));
  return prefix === undefined ? undefined : { prefix, rest: input.slice(prefix.length) };
}

/** Only strip a leading mention of the supplied bot identity. */
export function stripLeadingBotMention(text: string, botUid?: string): string {
  if (!botUid) return text;
  const input = text.trimStart();
  const mention = `@${botUid}`;
  if (input.slice(0, mention.length).toLowerCase() !== mention.toLowerCase()) return text;
  const rest = input.slice(mention.length);
  return rest === '' || /^\s/.test(rest) ? rest.trimStart() : text;
}

export function matchChatWakePrefix(
  text: string,
  wakePrefixes?: readonly string[],
  chatWakePrefix?: string,
  botUid?: string,
): { matched: boolean; strippedText: string } {
  const chatPrefix = chatWakePrefix?.trim();
  if (!chatPrefix) {
    const match = matchCommandPrefix(stripLeadingBotMention(text, botUid), wakePrefixes);
    return match ? { matched: true, strippedText: match.rest.trim() } : { matched: false, strippedText: text };
  }
  const input = stripLeadingBotMention(text, botUid).trimStart();
  const needsBoundary = /[A-Za-z0-9]$/.test(chatPrefix);
  for (const prefix of normalizeWakePrefixes(wakePrefixes)) {
    const combined = prefix + chatPrefix;
    if (!input.startsWith(combined)) continue;
    const rest = input.slice(combined.length);
    // An underscore continues an ASCII identifier, even though it is punctuation in Unicode.
    if (needsBoundary && rest && !/^(?!_)[\s\p{Script=Han}\p{Punctuation}]/u.test(rest)) continue;
    return { matched: true, strippedText: rest.trim() };
  }
  return { matched: false, strippedText: text };
}
