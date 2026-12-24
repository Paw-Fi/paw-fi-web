import { cloneElement, type ReactElement, type ReactNode } from "react";
import { coverage, loaders, routeNamespaces } from "virtual:i18n/index";

import {
  collectNamespaces,
  interpolate,
  namespaceOf,
  parseRich,
  resolveRefs,
  selectMessage,
  type MessageDict,
  type MessageVars,
  type RichPart,
} from "./format";
import { getLocaleInfo, LOCALES, type Locale } from "./locales";

// Messages are immutable build output, so sharing them between requests is safe.
const loaded = new Map<string, MessageDict>();
const pending = new Map<string, Promise<void>>();

export function hasNamespace(locale: Locale, namespace: string): boolean {
  return loaded.has(`${locale}/${namespace}`);
}

export function loadNamespace(
  locale: Locale,
  namespace: string,
): Promise<void> {
  const id = `${locale}/${namespace}`;
  let promise = pending.get(id);
  if (!promise) {
    promise = loaders[locale]()
      .then(({ default: namespaces }) => namespaces[namespace]?.())
      .then((module) => {
        loaded.set(id, module?.default ?? {});
      })
      .catch((error) => {
        // Allow a retry, for example after a transient chunk load failure.
        pending.delete(id);
        throw error;
      });
    pending.set(id, promise);
  }
  return promise;
}

export async function loadNamespaces(
  locale: Locale,
  namespaces: readonly string[],
): Promise<void> {
  await Promise.all(
    namespaces.map((namespace) => loadNamespace(locale, namespace)),
  );
}

export function translate(
  locale: Locale,
  key: string,
  vars?: MessageVars,
): string {
  const dict = loaded.get(`${locale}/${namespaceOf(key)}`) ?? {};
  const message = selectMessage(dict, key, getLocaleInfo(locale).intl, vars);
  if (message === undefined) {
    if (import.meta.env.DEV) {
      console.warn(`[i18n] Missing message ${locale}:${key}`);
    }
    return key;
  }
  return interpolate(message, vars);
}

function renderParts(
  parts: RichPart[],
  elements: ReactElement[],
  vars: MessageVars | undefined,
  path: string,
): ReactNode[] {
  const output: ReactNode[] = [];
  let text = "";
  const flush = () => {
    if (text) output.push(text);
    text = "";
  };
  parts.forEach((part, index) => {
    const key = `${path}${index}`;
    if (typeof part === "string") {
      for (const piece of part.split(/(\{\w+\})/)) {
        const name = /^\{(\w+)\}$/.exec(piece)?.[1];
        const value = name && vars && name in vars ? vars[name] : piece;
        if (typeof value === "string" || typeof value === "number") {
          text += String(value);
        } else if (value) {
          flush();
          output.push(
            typeof value === "object" && "$$typeof" in value
              ? cloneElement(value as ReactElement, { key: `${key}-${name}` })
              : (value as ReactNode),
          );
        }
      }
      return;
    }
    flush();
    const element = elements[part.tag];
    if (!element) return;
    output.push(
      part.children.length > 0
        ? cloneElement(
            element,
            { key },
            ...renderParts(part.children, elements, vars, `${key}.`),
          )
        : cloneElement(element, { key }),
    );
  });
  flush();
  return output;
}

export interface Translator {
  (key: string, vars?: MessageVars): string;
  /** For messages with markup: `<0>…</0>` wraps children in `elements[0]`. */
  rich: (
    key: string,
    elements: ReactElement[],
    vars?: MessageVars,
  ) => ReactNode;
}

/** The namespace must already be loaded. */
export function getT(locale: Locale, namespace: string): Translator {
  const t = ((key: string, vars?: MessageVars) =>
    translate(locale, `${namespace}.${key}`, vars)) as Translator;
  t.rich = (key, elements, vars) => {
    const fullKey = `${namespace}.${key}`;
    const dict = loaded.get(`${locale}/${namespace}`) ?? {};
    const message =
      selectMessage(dict, fullKey, getLocaleInfo(locale).intl, vars) ?? fullKey;
    return renderParts(parseRich(message), elements, vars, "");
  };
  return t;
}

/** Resolves message references synchronously; namespaces must be loaded. */
export function localizeSync<T>(locale: Locale, data: T): T {
  return resolveRefs(data, (key, vars) => translate(locale, key, vars));
}

export async function localize<T>(locale: Locale, data: T): Promise<T> {
  await loadNamespaces(locale, collectNamespaces(data));
  return localizeSync(locale, data);
}

export function namespacesForRoutes(routeIds: readonly string[]): string[] {
  return [
    ...new Set(routeIds.flatMap((id) => routeNamespaces[id] ?? ["common"])),
  ];
}

export function isTranslated(
  locale: Locale,
  namespaces: readonly string[],
): boolean {
  if (locale === "en") return true;
  const covered = new Set(coverage[locale]);
  return namespaces.every((namespace) => covered.has(namespace));
}

/** Languages whose interface is translated; used for browser-language redirects. */
export function publishedLocales(namespaces: readonly string[] = ["common"]) {
  return LOCALES.map((locale) => locale.code).filter((code) =>
    isTranslated(code, namespaces),
  );
}
