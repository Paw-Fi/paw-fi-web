"use client";

import { lazy, memo, Suspense, type ComponentType } from "react";
import { useReducedVisualEffects } from "@/hooks/use-reduced-visual-effects";

const stillBackground = (
  <div className="pointer-events-none fixed inset-0 z-[1] bg-[radial-gradient(circle_at_top,_rgba(248,113,113,0.10),_transparent_40%),radial-gradient(circle_at_bottom,_rgba(59,130,246,0.08),_transparent_35%)]" />
);

// Phones and Safari never show the beams, so they don't load them either.
// Only a decoration: a missing file must not cost the page, or a checkout.
const BackgroundBeams = lazy<ComponentType<{ className?: string }>>(() =>
  import("./shadcn-io/background-beams").then(
    (module) => ({ default: module.BackgroundBeams }),
    () => ({ default: () => stillBackground }),
  ),
);

/**
 * AmbientHalo component with a low-cost mobile/Safari fallback.
 */
const AmbientHalo = memo(() => {
  const reducedVisualEffects = useReducedVisualEffects();

  if (reducedVisualEffects) return stillBackground;

  return (
    <Suspense fallback={stillBackground}>
      <BackgroundBeams className="pointer-events-none fixed inset-0 z-[1]" />
    </Suspense>
  );
});

AmbientHalo.displayName = "AmbientHalo";

export default AmbientHalo;
