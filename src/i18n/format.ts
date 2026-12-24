/**
 * Pure message formatting. Kept free of bundler-only imports so data modules,
 * scripts and tests can use it directly under Node.
 *
 * Data modules store message references instead of prose: `t:<key>`, optionally
 * followed by `?<json variables>`.
 */
export type MessageVars = Record<string, unknown>;
export type MessageDict = Record<string, string>;

const REF_PATTERN = /^t:([^\s?]+\.[^\s?]+)(\?\{[\s\S]*\})?$/;

export function msg(key: string, vars?: MessageVars): string {
  return vars ? `t:${key}?${JSON.stringify(vars)}` : `t:${key}`;
}

export function parseRef(
  value: string,
): { key: string; vars?: MessageVars } | null {
  if (!value.startsWith("t:")) return null;
  const match = REF_PATTERN.exec(value);
  if (!match) return null;
  return {
    key: match[1],
    vars: match[2] ? (JSON.parse(match[2].slice(1)) as MessageVars) : undefined,
  };
}

export function namespaceOf(key: string): string {
  return key.slice(0, key.indexOf("."));
}

export function interpolate(message: string, vars?: MessageVars): string {
  if (!vars) return message;
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
    name in vars ? String(vars[name] ?? "") : placeholder,
  );
}

/**
 * Plural variants are stored as `<key>__one`, `<key>__few`, `<key>__many`; the
 * base key is the "other" form.
 */
export function selectMessage(
  dict: MessageDict,
  key: string,
  intlLocale: string,
  vars?: MessageVars,
): string | undefined {
  const count = vars?.count;
  if (typeof count === "number") {
    const category = new Intl.PluralRules(intlLocale).select(count);
    const variant = dict[`${key}__${category}`];
    if (variant !== undefined) return variant;
  }
  return dict[key];
}

/** Only plain objects and arrays are data; React elements and components are not. */
function isPlainContainer(value: object): boolean {
  if (Array.isArray(value)) return true;
  if ("$$typeof" in value) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function collectNamespaces(data: unknown): string[] {
  const found = new Set<string>();
  const visit = (value: unknown) => {
    if (typeof value === "string") {
      const ref = parseRef(value);
      if (!ref) return;
      found.add(namespaceOf(ref.key));
      if (ref.vars) visit(ref.vars);
      return;
    }
    if (value && typeof value === "object" && isPlainContainer(value)) {
      Object.values(value).forEach(visit);
    }
  };
  visit(data);
  return [...found];
}

/** Returns a copy of `data` with every message reference replaced by its text. */
export function resolveRefs<T>(
  data: T,
  translate: (key: string, vars?: MessageVars) => string,
): T {
  const visit = (value: unknown): unknown => {
    if (typeof value === "string") {
      const ref = parseRef(value);
      if (!ref) return value;
      return translate(
        ref.key,
        ref.vars ? (visit(ref.vars) as MessageVars) : undefined,
      );
    }
    if (!value || typeof value !== "object" || !isPlainContainer(value)) {
      return value;
    }
    if (Array.isArray(value)) return value.map(visit);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, visit(item)]),
    );
  };
  return visit(data) as T;
}

/** Chinese, Japanese and Thai do not put spaces between words. */
export function countWords(text: string, locale: string): number {
  if (!/^(ja|th|zh)/.test(locale)) return text.trim().split(/\s+/).length;
  // Site locale codes use "_" (zh_TW), which is not a valid BCP 47 tag.
  const tag = locale.replace("_", "-");
  const segments = new Intl.Segmenter(tag, { granularity: "word" }).segment(
    text,
  );
  return [...segments].filter((segment) => segment.isWordLike).length;
}

export type RichPart = string | { tag: number; children: RichPart[] };

/** Parses `Read <0>our guide</0>, {name}<1/>` into a tag tree. */
export function parseRich(message: string): RichPart[] {
  const root: RichPart[] = [];
  const stack: { tag: number; children: RichPart[] }[] = [];
  const current = () => stack[stack.length - 1]?.children ?? root;
  let cursor = 0;
  for (const match of message.matchAll(/<(\/?)(\d+)\s*(\/?)>/g)) {
    if (match.index > cursor)
      current().push(message.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const tag = Number(match[2]);
    if (match[3]) {
      current().push({ tag, children: [] });
    } else if (!match[1]) {
      const node = { tag, children: [] };
      current().push(node);
      stack.push(node);
    } else if (stack[stack.length - 1]?.tag === tag) {
      stack.pop();
    }
  }
  if (cursor < message.length) current().push(message.slice(cursor));
  return root;
}
