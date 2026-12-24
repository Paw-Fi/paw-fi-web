import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Link } from "@tanstack/react-router";
// Import WebP images with PNG fallback
import monekoImgWebp from "@/assets/images/home-showcase/moneko-ai.webp";
import monekoImgPng from "@/assets/images/home-showcase/moneko-ai.png";
import goalImgWebp from "@/assets/images/home-showcase/dashboard-goal-tracker.webp";
import goalImgPng from "@/assets/images/home-showcase/dashboard-goal-tracker.png";
import portfolioImgWebp from "@/assets/images/home-showcase/dashboard-porfolio.webp";
import portfolioImgPng from "@/assets/images/home-showcase/dashboard-porfolio.png";
import learningImgWebp from "@/assets/images/home-showcase/dashboard-learning.webp";
import learningImgPng from "@/assets/images/home-showcase/dashboard-learning.png";
import { useLocalized, useT } from "@/i18n/react";

const featuresMessages = [
  {
    id: "budget-planner",
    title: "t:home.budget_planner",
    routeLink: "/tracker",
    description:
      "t:home.create_a_realistic_monthly_plan_with_clear",
    imageWebp: goalImgWebp,
    imagePng: goalImgPng,
  },
  {
    id: "savings-goals",
    title: "t:home.savings_goals",
    routeLink: "/tracker",
    description:
      "t:home.set_target_amounts_and_timeframes_then_see",
    imageWebp: monekoImgWebp,
    imagePng: monekoImgPng,
  },
  {
    id: "spending-overview",
    title: "t:home.spending_overview",
    routeLink: "/portfolio",
    description:
      "t:home.understand_fixed_vs_variable_costs_and_keep",
    imageWebp: portfolioImgWebp,
    imagePng: portfolioImgPng,
  },
  {
    id: "learning",
    title: "t:home.budgeting_lessons",
    routeLink: "/learning",
    description:
      "t:home.short_practical_lessons_on_budgeting_basics",
    imageWebp: learningImgWebp,
    imagePng: learningImgPng,
  },
];

export function DashboardShowcase() {
  const t = useT("home");
  const features = useLocalized(featuresMessages);
  const [selectedFeature, setSelectedFeature] = useState(features[3]);

  return (
    <section className="relative z-10 px-4 py-24 sm:px-6 sm:py-32 lg:px-8">
      <div className="mx-auto max-w-6xl">
        {/* Section Header */}
        <div className="mb-16 text-center">
          <h2 className="text-foreground font-lato mb-6 text-4xl leading-tight font-bold sm:text-5xl md:text-6xl">
            {t("your_ai_budgeting_dashboard")}
          </h2>

          <p className="text-muted-foreground font-lato mx-auto max-w-3xl text-xl leading-relaxed">
            {t("build_a_clear_monthly_plan_set_savings")}
          </p>
        </div>

        {/* Tab Navigation */}
        <div className="mb-12">
          <div className="flex flex-wrap justify-center gap-2 rounded-2xl border border-white/20 p-2 backdrop-blur-xl">
            {features.map((feature) => (
              <button
                key={feature.id}
                onClick={() => setSelectedFeature(feature)}
                className={`rounded-xl px-6 py-3 text-sm font-semibold transition-all duration-300 ${
                  selectedFeature.id === feature.id
                    ? "bg-primary text-primary-foreground shadow-lg dark:text-white"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {feature.title}
              </button>
            ))}
          </div>
        </div>

        {/* Dashboard Display */}
        <div className="relative">
          {/* Browser Frame */}
          <div className="overflow-hidden rounded-2xl border border-white/20 shadow-2xl backdrop-blur-xl">
            {/* Browser Header */}
            <div className="flex items-center justify-between border-b border-white/20 px-6 py-4">
              <div className="flex items-center space-x-2">
                <div className="h-3 w-3 rounded-full bg-red-500"></div>
                <div className="h-3 w-3 rounded-full bg-yellow-500"></div>
                <div className="h-3 w-3 rounded-full bg-green-500"></div>
              </div>
              <div className="mx-6 flex-1">
                <div className="text-muted-foreground rounded-lg border border-white/20 px-4 py-2 text-sm">
                  moneko.io{selectedFeature.routeLink}
                </div>
              </div>
              <div />
            </div>

            {/* Dashboard Content */}
            <div className="relative">
              <div key={selectedFeature.id} className="relative">
                <picture>
                  <source
                    srcSet={selectedFeature.imageWebp}
                    type="image/webp"
                  />
                  <img
                    src={selectedFeature.imagePng}
                    alt={selectedFeature.title}
                    className="h-auto w-full object-cover"
                    width={1280}
                    height={720}
                    loading="lazy"
                    decoding="async"
                  />
                </picture>
              </div>
            </div>
          </div>

          {/* Feature Description */}
          <div key={selectedFeature.id} className="mt-8 text-center">
            <h3 className="text-foreground font-lato mb-4 text-2xl font-bold">
              {selectedFeature.title}
            </h3>
            <p className="text-muted-foreground font-lato mx-auto mb-8 max-w-3xl text-lg leading-relaxed">
              {selectedFeature.description}
            </p>
            <Button
              asChild
              size="lg"
              className="px-8 py-3 text-lg font-semibold dark:text-white"
            >
              <Link to="/how-it-works">{t.rich("try", [], { title: selectedFeature.title })}</Link>
            </Button>
          </div>
        </div>
      </div>
    </section>
  );
}
