import { cn } from "@/lib/utils";

interface ThemedScreenshotProps {
  light: string;
  dark: string;
  alt: string;
  width: number;
  height: number;
  className: string;
}

/**
 * Page colours turn dark for a dark system or a `.dark` class, so these do too.
 * Lazy loading keeps the hidden file from being fetched.
 */
export function ThemedScreenshot({
  light,
  dark,
  className,
  ...image
}: ThemedScreenshotProps) {
  return (
    <>
      <img
        {...image}
        src={light}
        loading="lazy"
        className={cn(className, "dark:hidden [.dark_&]:hidden")}
      />
      <img
        {...image}
        src={dark}
        loading="lazy"
        className={cn(className, "hidden dark:block [.dark_&]:block")}
      />
    </>
  );
}
