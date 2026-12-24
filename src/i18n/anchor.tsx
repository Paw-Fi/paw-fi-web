import type { AnchorHTMLAttributes } from "react";

import { useLocalizedPath } from "./react";

/** A plain `<a>` for internal URLs that keeps the visitor's language. */
export function LocalizedAnchor({
  href,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  const localizedPath = useLocalizedPath();
  return <a {...props} href={localizedPath(href)} />;
}
