import mobileScreenshotDark from "@assets/images/app/mobile-app-dark.webp";
import mobileScreenshotLight from "@assets/images/app/mobile-app-light.webp";
import { Iphone } from "@/components/ui/iphone";
import { ThemedScreenshot } from "@/components/ui/themed-screenshot";

interface AppPhoneProps {
  alt: string;
  className: string;
}

/** The app's home screen inside an iPhone frame. Size it with a width class. */
export function AppPhone({ alt, className }: AppPhoneProps) {
  return (
    <Iphone className={className}>
      <ThemedScreenshot
        light={mobileScreenshotLight}
        dark={mobileScreenshotDark}
        alt={alt}
        width={640}
        height={1392}
        className="h-full w-full object-cover object-top"
      />
    </Iphone>
  );
}
