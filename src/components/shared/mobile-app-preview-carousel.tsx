"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { motion, useInView, type Variants } from "framer-motion";

import { Carousel } from "@/components/ui/apple-cards-carousel";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { Iphone } from "@/components/ui/iphone";
import { cn } from "@/lib/utils";
import mockupVideo1 from "@assets/videos/mockups/1.mp4";
import mockupPoster1 from "@assets/copies/videos-mockups-1.webp";
import mockupVideo2 from "@assets/videos/mockups/2.mp4";
import mockupPoster2 from "@assets/copies/videos-mockups-2.webp";
import mockupVideo3 from "@assets/videos/mockups/3.mp4";
import mockupPoster3 from "@assets/copies/videos-mockups-3.webp";
import mockupVideo4 from "@assets/videos/mockups/4.mp4";
import mockupVideo5 from "@assets/videos/mockups/5.mp4";
import mockupPoster5 from "@assets/copies/videos-mockups-5.webp";
import mockupVideo6 from "@assets/videos/mockups/6.mp4";
import mockupPoster6 from "@assets/copies/videos-mockups-6.webp";
import mockupVideo7 from "@assets/videos/mockups/7.mp4";
import mockupPoster7 from "@assets/copies/videos-mockups-7.webp";
import mockupVideo8 from "@assets/videos/mockups/8.mp4";
import mockupPoster8 from "@assets/copies/videos-mockups-8.webp";
import { useLocalized, useT } from "@/i18n/react";

export interface MobileAppPreviewSlide {
  src: string;
  videoSrc?: string;
  title: string;
  alt?: string;
}

interface MobileAppPreviewCarouselProps {
  title?: string;
  description?: string;
  slides?: MobileAppPreviewSlide[];
  className?: string;
  contentClassName?: string;
  carouselClassName?: string;
  showDownloadButtons?: boolean;
  headerSlot?: ReactNode;
  footerSlot?: ReactNode;
}

export const defaultMobileAppPreviewSlides: MobileAppPreviewSlide[] = [
  {
    src: mockupPoster8,
    videoSrc: mockupVideo8,
    title: "t:shared.log_expenses_on_whatsapp",
  },
  {
    src: mockupPoster1,
    videoSrc: mockupVideo1,
    title: "t:shared.track_spending_in_chat",
  },
  {
    src: mockupPoster7,
    videoSrc: mockupVideo7,
    title: "t:shared.auto_track_apple_pay",
  },
  {
    src: mockupPoster3,
    videoSrc: mockupVideo3,
    title: "t:shared.split_expenses_instantly",
    alt: "t:shared.monekos_settlement_screen_shows_what_members_of",
  },
  {
    src: mockupPoster5,
    videoSrc: mockupVideo5,
    title: "t:shared.envelope_budgeting",
    alt: "t:shared.monekos_budget_screen_shows_the_monthly",
  },
    {
    src: mockupPoster6,
    videoSrc: mockupVideo6,
    title: "t:shared.sync_bank_transactions",
  },
    {
    src: mockupPoster2,
    videoSrc: mockupVideo2,
    title: "t:shared.import_data_in_seconds",
  },
    {
    src: mockupPoster3,
    videoSrc: mockupVideo4,
    title: "t:shared.multi_currency_support",
  },
];

const containerVariants: Variants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      duration: 0.6,
      staggerChildren: 0.1,
      delayChildren: 0.1,
    },
  },
};

const itemVariants: Variants = {
  hidden: { opacity: 0, y: 20 },
  visible: {
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.6,
      ease: "easeOut",
    },
  },
};

export function MobileAppPreviewCarousel({
  title: titleProp,
  description: descriptionProp,
  slides: slideData = defaultMobileAppPreviewSlides,
  className,
  contentClassName,
  carouselClassName,
  showDownloadButtons = false,
  headerSlot,
  footerSlot,
}: MobileAppPreviewCarouselProps) {
  const t = useT("shared");
  const slides = useLocalized(slideData);
  const title = titleProp ?? t("a_smarter_way_to_track_every_expense");
  const description = descriptionProp ?? t("add_expenses_by_chat_follow_your_spending");
  const [carouselIndex, setCarouselIndex] = useState(0);
  const [isDesktop, setIsDesktop] = useState(false);
  const activeIndices =
    slides.length === 0
      ? []
      : isDesktop
        ? [Math.max(0, carouselIndex - 1), carouselIndex]
        : [carouselIndex];
  // The recordings weigh 9 MB together: they wait until the visitor is one
  // screen away, and then only the playing ones and their neighbours load.
  const sectionRef = useRef<HTMLElement>(null);
  const isNear = useInView(sectionRef, { once: true, margin: "100% 0px" });
  const isBesideActive = (index: number) =>
    activeIndices.some((active) => Math.abs(active - index) <= 1);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(min-width: 1024px)");

    const updateIsDesktop = () => {
      setIsDesktop(mediaQuery.matches);
    };

    updateIsDesktop();
    mediaQuery.addEventListener("change", updateIsDesktop);

    return () => {
      mediaQuery.removeEventListener("change", updateIsDesktop);
    };
  }, []);

  return (
    <section
      ref={sectionRef}
      className={cn(
        "relative z-10 overflow-hidden px-4 py-20 sm:px-6 lg:px-8",
        className,
      )}
    >
      <motion.div
        className={cn(
          "mx-auto flex max-w-7xl flex-col items-center",
          contentClassName,
        )}
        variants={containerVariants}
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-50px" }}
      >
        <motion.div className="text-left" variants={itemVariants}>
          {headerSlot}
        <div className="mb-12 text-center">
          <h2 className="text-foreground mb-4 text-3xl font-bold tracking-tighter sm:text-4xl md:text-5xl">
            {title}
          </h2>
          <p className="text-muted-foreground mx-auto max-w-[800px] text-lg">
           {description}
          </p>
        </div>

          {showDownloadButtons && (
            <div className="mt-6 mb-4 flex flex-col justify-center gap-3 sm:flex-row">
              <AppleDownloadButton />
              <AndroidDownloadButton />
            </div>
          )}
          {footerSlot}
        </motion.div>

        <Carousel
          className={cn(
            "h-[540px] md:h-[620px] lg:h-[600px] xl:h-[600px] 2xl:h-[700px]",
            carouselClassName,
          )}
          onCurrentIndexChange={setCarouselIndex}
          items={slides.map((slide, index) => (
            <motion.div
              key={`${slide.title}-${index}`}
              className="relative flex w-[280px] flex-col items-center px-4 text-left sm:w-[340px]"
              variants={itemVariants}
            >
              <h3 className="text-foreground pt-2 pb-6 text-md font-medium tracking-tight sm:text-xl">
                {slide.title}
              </h3>
            </motion.div>
          ))}
          iphoneMockups={slides.map((slide, index) => (
            <motion.div
              key={`${slide.title}-phone-${index}`}
              className="flex h-[80%] w-full flex-1 items-end justify-center"
              variants={itemVariants}
            >
              <Iphone
                src={slide.src}
                imageLoading={isNear ? "eager" : "lazy"}
                showDynamicIsland={false}
                role="img"
                aria-label={
                  slide.alt ?? t("in_the_moneko_mobile_app", { title: slide.title })
                }
                className="h-full w-auto"
              >
                {slide.videoSrc ? (
                  <PreviewPhoneVideo
                    posterSrc={isNear ? slide.src : undefined}
                    videoSrc={slide.videoSrc}
                    isActive={isNear && activeIndices.includes(index)}
                    mayLoad={isNear && isBesideActive(index)}
                  />
                ) : null}
              </Iphone>
            </motion.div>
          ))}
        />
      </motion.div>
    </section>
  );
}

function PreviewPhoneVideo({
  posterSrc,
  videoSrc,
  isActive,
  mayLoad,
}: PreviewPhoneVideoProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hasStartedLoading, setHasStartedLoading] = useState(false);

  useEffect(() => {
    if (mayLoad) setHasStartedLoading(true);
  }, [mayLoad]);

  const playVideo = () => {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    const playPromise = video.play();

    if (playPromise !== undefined) {
      void playPromise.catch(() => {});
    }
  };

  useEffect(() => {
    const video = videoRef.current;

    if (!video) {
      return;
    }

    if (!isActive) {
      video.pause();
      return;
    }

    playVideo();
  }, [isActive]);

  return (
    <video
      ref={videoRef}
      className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover object-center"
      src={videoSrc}
      poster={posterSrc}
      loop
      muted
      playsInline
      preload={hasStartedLoading ? "auto" : "none"}
      aria-hidden="true"
      onCanPlay={isActive ? playVideo : undefined}
    />
  );
}

interface PreviewPhoneVideoProps {
  posterSrc?: string;
  videoSrc: string;
  isActive: boolean;
  mayLoad: boolean;
}
