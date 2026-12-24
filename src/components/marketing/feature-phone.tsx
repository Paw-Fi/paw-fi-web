"use client";

import { useEffect, useRef } from "react";

import { AppPhone } from "@/components/shared/app-phone";
import { Iphone } from "@/components/ui/iphone";
import {
  FEATURE_MEDIA,
  type FeatureVideo,
} from "@/data/features/feature-media";
import type { FeatureSlug } from "@/data/features/links";
import { useT } from "@/i18n/react";

const PHONE_SIZE = "w-56 shrink-0 lg:w-60";

interface FeaturePhoneProps {
  slug: FeatureSlug;
  /** Localized feature name, used to describe the recording. */
  name: string;
}

/** The recording, photo or screenshot that matches the feature. */
export function FeaturePhone({ slug, name }: FeaturePhoneProps) {
  const t = useT("feature-page");
  const shared = useT("shared");
  const media = FEATURE_MEDIA[slug];

  return (
    <div className="bg-primary/10 mx-auto flex w-full max-w-sm justify-center rounded-3xl px-6 py-8">
      {!media ? (
        <AppPhone alt={t("screenshot_alt")} className={PHONE_SIZE} />
      ) : "video" in media ? (
        // The recordings already show the Dynamic Island.
        <Iphone className={PHONE_SIZE} showDynamicIsland={false}>
          <ScreenRecording
            key={media.video}
            {...media}
            label={shared("in_the_moneko_mobile_app", { title: name })}
          />
        </Iphone>
      ) : (
        <img
          src={media.photo}
          alt={t("receipt_alt")}
          width={640}
          height={618}
          className="h-auto w-full -rotate-2 rounded-2xl shadow-xl"
        />
      )}
    </div>
  );
}

/** A muted recording that downloads and plays only while it is on screen. */
function ScreenRecording({ video, poster, label }: ScreenRecordingProps) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    // With reduced motion the poster stays and the video is never downloaded.
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // The server-rendered element lacks the `muted` that autoplay requires.
    element.muted = true;

    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)?.isIntersecting) {
        // Autoplay can be refused, such as in Low Power Mode.
        void element.play().catch(() => {});
      } else {
        element.pause();
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return (
    <video
      ref={ref}
      src={video}
      poster={poster}
      aria-label={label}
      muted
      loop
      playsInline
      preload="none"
      className="h-full w-full object-cover"
    />
  );
}

interface ScreenRecordingProps extends FeatureVideo {
  label: string;
}
