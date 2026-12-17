"use client";

import { Suspense, lazy, type ComponentType, type ReactNode } from "react";
import "@/types/route-types";
import { HomeHeader } from "@/components/index/header";
import { useInView } from "react-intersection-observer";
import { CompareWithChatGptButton } from "@/components/homepage/compare-with-chatgpt-button";

// V2 Components
import { HeroV2 } from "@/components/homepage/v2/hero-v2";

// Existing Components
import { Footer } from "@/components/homepage/footer";
import { BudgetingComparisonLinks } from "@/components/geo/budgeting-comparison-links";

const AmbientHalo = lazy<ComponentType>(() =>
  import("@/components/ui/ambient-halo").catch((error: unknown) => {
    // Keep the landing page usable if the decorative effect fails to load.
    console.warn("Could not load the homepage background effect", error);
    return { default: () => null };
  }),
);

const UserCommunityShowcase = lazy(() =>
  import("@/components/homepage/user-community-showcase").then((module) => ({
    default: module.UserCommunityShowcase,
  })),
);
const MobileAppPreviewCarousel = lazy(() =>
  import("@/components/shared/mobile-app-preview-carousel").then((module) => ({
    default: module.MobileAppPreviewCarousel,
  })),
);
const CaptureSection = lazy(() =>
  import("@/components/homepage/v2/capture-section").then((module) => ({
    default: module.CaptureSection,
  })),
);
const FeaturesSection = lazy(() =>
  import("@/components/homepage/v2/features-section").then((module) => ({
    default: module.FeaturesSection,
  })),
);
const ProductOverviewSection = lazy(() =>
  import("@/components/homepage/v2/product-overview-section").then(
    (module) => ({
      default: module.ProductOverviewSection,
    }),
  ),
);
const HowItWorksSection = lazy(() =>
  import("@/components/homepage/v2/how-it-works-section").then((module) => ({
    default: module.HowItWorksSection,
  })),
);
const DataOwnershipSection = lazy(() =>
  import("@/components/sections/data-ownership-section").then((module) => ({
    default: module.DataOwnershipSection,
  })),
);
const ComparisonTable = lazy(() =>
  import("@/components/homepage/v2/comparison-table").then((module) => ({
    default: module.ComparisonTable,
  })),
);
const FAQSection = lazy(() => import("@/components/homepage/new/faq-section"));
const CTASection = lazy(() =>
  import("@/components/homepage/v2/cta-section").then((module) => ({
    default: module.CTASection,
  })),
);

// Discord URL for community link
export const DISCORD_URL = "https://discord.gg/M2Dgujvtze";

interface HomePageRouteComponentProps {
  children?: ReactNode;
}

export function HomePageRouteComponent({
  children,
}: HomePageRouteComponentProps = {}) {
  const deferredSectionFallback =
    "mx-auto my-6 w-full max-w-6xl rounded-[32px] border border-border/40 bg-background/60 p-10";

  const { ref: heroRef, inView: heroInView } = useInView({
    threshold: 0,
    rootMargin: "-100px 0px 0px 0px", // Offset for header so it hides slightly after scrolling past
    initialInView: true,
  });

  return (
    <div className="bg-background selection:bg-primary/20 relative min-h-screen font-sans">
      <Suspense fallback={null}>
        <AmbientHalo />
      </Suspense>

      <HomeHeader />

      <main className="flex-1">
        {/* Hero Section */}
        <div ref={heroRef}>
          <HeroV2 />
        </div>

        {!heroInView && (
          <div className="animate-in fade-in slide-in-from-bottom-5 zoom-in-95 fixed right-0 bottom-6 left-0 z-50 mx-auto flex w-full max-w-[90%] justify-center duration-300 sm:bottom-10 sm:max-w-max">
            <CompareWithChatGptButton
              source="compare-with-chatgpt-sticky"
              labelClassName="truncate"
              className="border-primary/20 bg-background/80 hover:bg-background/95 text-foreground group w-full rounded-full shadow-[0_8px_30px_rgba(var(--primary),0.2)] backdrop-blur-md transition-all duration-300 sm:w-auto"
            />
          </div>
        )}

        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[32rem]`} />
          }
        >
          <MobileAppPreviewCarousel
            title="A smarter way to track every expense"
            description="Add expenses by chat, follow your spending in real time, and get a clearer view of where your money goes—without the friction of traditional budgeting apps."
          />
        </Suspense>
        {/* Core Features Bento Grid (Pockets, Households, Insights) */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[28rem]`} />
          }
        >
          <FeaturesSection />
        </Suspense>

        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[42rem]`} />
          }
        >
          <ProductOverviewSection />
        </Suspense>

        {/* Social Proof: User Reviews & Ratings */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[28rem]`} />
          }
        >
          <UserCommunityShowcase />
        </Suspense>

        {/* Deep Dive 2: Capture (The Magic) */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[32rem]`} />
          }
        >
          <CaptureSection />
        </Suspense>

        {/* Deep Dive 1: How it Works (Workflow) */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[32rem]`} />
          }
        >
          <HowItWorksSection />
        </Suspense>

        {/* Data Ownership Section - Trust & Safety */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[18rem]`} />
          }
        >
          <DataOwnershipSection />
        </Suspense>

        {/* Deep Dive 4: Comparison (Why us) */}
        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[28rem]`} />
          }
        >
          <ComparisonTable />
        </Suspense>

        {children}

        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[24rem]`} />
          }
        >
          <FAQSection />
        </Suspense>

        <Suspense
          fallback={
            <div className={`${deferredSectionFallback} min-h-[18rem]`} />
          }
        >
          <CTASection />
        </Suspense>
      </main>

      <BudgetingComparisonLinks />
      <Footer />
    </div>
  );
}
