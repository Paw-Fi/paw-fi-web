import { useState, type CSSProperties, type HTMLAttributes } from "react";

import { entrances } from "@/lib/entrances";
import { cn } from "@/lib/utils";

/** What motion does when a transition names no duration. */
const DEFAULT_FADE = "300ms cubic-bezier(0.25, 0.1, 0.35, 1)";
const DEFAULT_MOVE =
  "300ms linear(0, 0.125, 0.39, 0.67, 0.895, 1.039, 1.107, 1.119, 1.099, 1.066, 1.033, 1.008, 1)";
const DEFAULT_SCALE = "125ms linear(0, 0.132, 0.399, 0.666, 0.871, 1)";

export interface EntranceProps extends HTMLAttributes<HTMLElement> {
  as?: "div" | "h1" | "p";
  /** Where the element comes from, in pixels. */
  x?: number;
  y?: number;
  scale?: number;
  /** In seconds, as in motion. */
  duration?: number;
  delay?: number;
  ease?: string;
}

/**
 * Fades an element in when the page opens. It looks like motion's
 * `initial={{ opacity: 0, y }} animate={{ opacity: 1, y: 0 }}`, but starts with
 * the first paint: motion sends the element invisible and shows it once all
 * scripts have run, so visitors look at an empty page until then.
 *
 * Use it for what stands on a page's first screen, and motion for what reacts
 * to the visitor (scrolling into view, hovering, leaving). Whatever the browser
 * still has to work out, like prices in the visitor's currency, has to wait for
 * the scripts.
 */
export function Entrance({
  as: Element = "div",
  x,
  y,
  scale,
  duration,
  delay = 0,
  ease = "ease-out",
  className,
  style,
  ...props
}: EntranceProps) {
  const [isStill] = useState(entrances.areOff);
  if (isStill)
    return <Element className={className} style={style} {...props} />;

  const own = duration === undefined ? null : `${duration * 1000}ms ${ease}`;
  const from = [
    x !== undefined && `translateX(${x}px)`,
    y !== undefined && `translateY(${y}px)`,
    scale !== undefined && `scale(${scale})`,
  ].filter(Boolean);
  const move = own ?? (scale === undefined ? DEFAULT_MOVE : DEFAULT_SCALE);
  const wait = `${Math.round(delay * 1000)}ms`;

  return (
    <Element
      className={cn("entrance", className)}
      style={
        {
          "--entrance-fade": `${own ?? DEFAULT_FADE} ${wait}`,
          ...(from.length > 0 && {
            "--entrance-move": `${move} ${wait}`,
            "--entrance-from": from.join(" "),
          }),
          ...style,
        } as CSSProperties
      }
      {...props}
    />
  );
}
