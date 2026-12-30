import type { ReactNode } from "react";
import { Helmet as BaseHelmet, HelmetProvider } from "@dr.pogodin/react-helmet";

/**
 * Helmet with the provider it needs. In the root the provider made every page
 * load the library, a few pages use it.
 */
export function Helmet({ children }: { children: ReactNode }) {
  return (
    <HelmetProvider>
      <BaseHelmet>{children}</BaseHelmet>
    </HelmetProvider>
  );
}
