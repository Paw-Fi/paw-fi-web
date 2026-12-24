"use client";

import { useState, useEffect } from "react";
import { BentoGrid, BentoCard } from "@/components/ui/bento-grid";
import { OrbitingCircles } from "@/components/ui/orbiting-circles";
import { TypingAnimation } from "@/components/ui/typing-animation";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useInView } from "react-intersection-observer";
import { Area, AreaChart, CartesianGrid, XAxis } from "recharts";
import { PolarAngleAxis, PolarGrid, Radar, RadarChart } from "recharts";
import {
  ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from "@/components/ui/chart";
import { TrendingUp, Target, Brain, Zap } from "lucide-react";
import { Link } from "@tanstack/react-router";
import { Button } from "../ui/button";
import { Badge } from "@/components/ui/badge";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import monekoIcon from "@/assets/images/logo/moneko.png";
import { useLocalized, useT } from "@/i18n/react";

// AI Chat interface with animations
const AIChat = () => {
  const t = useT("home");
  const { ref, inView } = useInView({ threshold: 0.3, triggerOnce: true });
  const [showLoading, setShowLoading] = useState(false);
  const [showTyping, setShowTyping] = useState(false);

  useEffect(() => {
    if (inView) {
      // Start loading indicator after 0.5s
      const loadingTimer = setTimeout(() => {
        setShowLoading(true);
      }, 500);

      // Hide loading and start typing after 1.5s total (1s loading)
      const typingTimer = setTimeout(() => {
        setShowLoading(false);
        setShowTyping(true);
      }, 1500);

      return () => {
        clearTimeout(loadingTimer);
        clearTimeout(typingTimer);
      };
    }
  }, [inView]);

  return (
    <div
      ref={ref}
      className="flex h-full w-full flex-col bg-gradient-to-br from-blue-50/50 to-purple-50/50 p-6 dark:from-blue-950/30 dark:to-purple-950/30"
    >
      {/* Chat Messages */}
      <div className="min-h-0 flex-1 space-y-4 overflow-hidden">
        {/* User Message - Top Right */}
        <div className="flex items-start justify-end gap-3">
          <div className="bg-card max-w-[85%] rounded-2xl p-4 shadow-sm">
            <p className="text-foreground text-sm">
              {t("help_me_create_a_budget_for_saving")}
            </p>
          </div>
          <Avatar className="size-9 flex-shrink-0">
            <AvatarImage
              src="https://randomuser.me/api/portraits/women/3.jpg"
              alt={t("user")}
            />
            <AvatarFallback>{t("u")}</AvatarFallback>
          </Avatar>
        </div>

        {/* AI Response - Bottom Left */}
        <div className="flex items-start gap-3">
          <img
            src={monekoIcon}
            alt="Moneko AI"
            className="size-10 flex-shrink-0 rounded-full"
          />
          <div className="bg-primary text-primary-foreground max-w-[90%] rounded-2xl p-4 shadow-sm">
            {showLoading && !showTyping && (
              <div className="flex items-center gap-2">
                <div className="flex space-x-1">
                  <div className="bg-primary-foreground/70 h-1.5 w-1.5 animate-bounce rounded-full [animation-delay:-0.3s]"></div>
                  <div className="bg-primary-foreground/70 h-1.5 w-1.5 animate-bounce rounded-full [animation-delay:-0.15s]"></div>
                  <div className="bg-primary-foreground/70 h-1.5 w-1.5 animate-bounce rounded-full"></div>
                </div>
                <span className="text-primary-foreground/70 text-xs">
                  {t("analyzing")}
                </span>
              </div>
            )}
            {showTyping && (
              <TypingAnimation
                className="text-sm font-normal"
                duration={20}
                startOnView={false}
              >
                {t("based_on_your_financial_patterns_and_preferences")}{" "}
              </TypingAnimation>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

// Small dot + pill tag used in feature orbits (design-system compliant)
const FeatureTag = ({ label }: { label: string }) => (
  <div className="relative flex h-full !w-64 items-center justify-center">
    <span
      aria-hidden="true"
      className="bg-primary shadow-primary/30 block h-2 w-2 rounded-full shadow-sm"
    />
    <Badge
      aria-label={label}
      variant="outline"
      className="bg-card/80 border-border text-foreground absolute left-full ml-2 rounded-full border px-3 py-1 text-xs font-medium shadow-sm backdrop-blur"
    >
      {label}
    </Badge>
  </div>
);

// Dashboard Features Orbit with pill-style tags
const TechStack = () => {
  const t = useT("home");
  const prefersReducedMotion = usePrefersReducedMotion();
  // Use a more reasonable speed reduction or disable animation entirely
  const motionSpeed = prefersReducedMotion ? 0 : 1; // 0 = no animation, 1 = normal speed

  return (
    <div className="bg-subtle-background relative h-full w-full overflow-hidden">
      {/* Full container for orbiting tags */}
      <div className="absolute inset-0 top-24 flex scale-100 items-center justify-center lg:top-12 lg:scale-115">
        {/* Center Logo */}
        <div className="bg-primary ring-primary/10 relative z-20 flex h-20 w-20 items-center justify-center rounded-full shadow-lg ring-8">
          <img
            src={monekoIcon}
            alt="Moneko"
            className="h-14 w-14 rounded-full object-cover"
          />
        </div>

        {/* Only render orbiting circles if animation is enabled */}
        {motionSpeed > 0 && (
          <>
            {/* Inner Ring */}
            <OrbitingCircles
              iconSize={16}
              radius={90}
              duration={27}
              path
              speed={motionSpeed}
            >
              <FeatureTag label={t("emergency_fund")} />
              <FeatureTag label={t("smart_saving")} />
            </OrbitingCircles>

            {/* Outer Ring */}
            <OrbitingCircles
              iconSize={16}
              radius={120}
              duration={32}
              reverse
              path
              speed={motionSpeed}
            >
              <FeatureTag label={t("goal_plan")} />
              <FeatureTag label={t("budget_tips")} />
            </OrbitingCircles>

            {/* Outer Ring */}
            <OrbitingCircles
              iconSize={16}
              radius={160}
              duration={21}
              reverse
              path
              speed={motionSpeed}
            >
              <FeatureTag label={t("bad_debt")} />
              <FeatureTag label={t("investment")} />
            </OrbitingCircles>
          </>
        )}
      </div>
      <div className="from-background pointer-events-none absolute bottom-20 left-0 z-20 h-20 w-full bg-gradient-to-t to-transparent dark:from-neutral-900"></div>
    </div>
  );
};

// Portfolio Growth Area Chart
const FinancialGrowth = () => {
  const t = useT("home");
  const portfolioData = [
    { month: t("jan"), withMoneko: 25000, withoutMoneko: 10000 },
    { month: t("feb"), withMoneko: 29000, withoutMoneko: 12200 },
    { month: t("mar"), withMoneko: 24000, withoutMoneko: 8500 },
    { month: t("apr"), withMoneko: 38000, withoutMoneko: 14000 },
    { month: t("may"), withMoneko: 35000, withoutMoneko: 15800 },
    { month: t("jun"), withMoneko: 44000, withoutMoneko: 22500 },
  ];

  const chartConfig = {
    withMoneko: {
      label: t("with_moneko"),
      // Use success green from design tokens
      color: "var(--chart-success)",
    },
    withoutMoneko: {
      label: t("traditional"),
      // Muted foreground for baseline comparison
      color: "hsl(var(--muted-foreground))",
    },
  } satisfies ChartConfig;

  return (
    <div className="h-full w-full bg-green-50/40 p-4 dark:bg-green-950/20">
      <div className="flex h-full flex-col">
        {/* Header */}
        <div className="mb-3">
          <h3 className="text-foreground mb-2 font-medium">{t("portfolio_growth")}</h3>
          <div className="flex items-baseline gap-2">
            <span className="text-primary text-lg font-light">$42,000</span>
            <span className="text-muted-foreground text-xs">+171%</span>
          </div>
        </div>

        {/* Chart */}
        <div className="h-full -translate-y-20">
          <ChartContainer config={chartConfig} className="h-full w-full">
            <AreaChart
              accessibilityLayer
              data={portfolioData}
              margin={{ left: 12, right: 12, top: 12, bottom: 16 }}
            >
              <CartesianGrid
                vertical={false}
                strokeDasharray="3 3"
                className="opacity-20"
              />
              <XAxis
                dataKey="month"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                className="text-xs"
                tickFormatter={(v) => String(v).slice(0, 3)}
              />
              <ChartTooltip
                cursor={false}
                content={<ChartTooltipContent indicator="line" />}
              />
              {/* Baseline (Traditional) */}
              <Area
                dataKey="withoutMoneko"
                type="natural"
                strokeWidth={2}
                strokeOpacity={0.5}
                fill="var(--color-withoutMoneko)"
                fillOpacity={0.12}
                stroke="var(--color-withoutMoneko)"
                dot={false}
                activeDot={{ r: 3 }}
              />
              {/* With Moneko - success green */}
              <Area
                dataKey="withMoneko"
                type="natural"
                strokeWidth={2}
                strokeOpacity={0.9}
                fill="var(--color-withMoneko)"
                fillOpacity={0.35}
                stroke="var(--color-withMoneko)"
                dot={false}
                activeDot={{ r: 3 }}
              />
              <ChartLegend content={<ChartLegendContent />} />
            </AreaChart>
          </ChartContainer>
        </div>
      </div>
    </div>
  );
};

// Financial Health Radar Chart
const FinancialHealth = () => {
  const t = useT("home");
  const healthData = [
    { category: t("savings"), score: 85, maxScore: 100 },
    { category: t("investments"), score: 72, maxScore: 100 },
    { category: t("debt_management"), score: 90, maxScore: 100 },
    { category: t("emergency_fund_2"), score: 95, maxScore: 100 },
    { category: t("budget_control"), score: 78, maxScore: 100 },
    { category: t("credit_score"), score: 88, maxScore: 100 },
  ];

  const chartConfig = {
    score: {
      label: t("score"),
      color: "var(--chart-primary)",
    },
    maxScore: {
      label: t("max_score"),
      color: "var(--chart-primary-transparent)",
    },
  } satisfies ChartConfig;

  return (
    <div className="h-full w-full bg-purple-50/50 p-4 dark:bg-purple-950/30">
      <div className="flex h-full flex-col">
        {/* Header */}
        <div className="mb-4 text-center">
          <h3 className="text-foreground mb-1 font-medium">{t("financial_health")}</h3>
          <div className="flex items-baseline justify-center gap-2">
            <span className="text-primary text-xl font-light">84.7</span>
            <span className="text-muted-foreground text-xs">/ 100</span>
          </div>
        </div>

        {/* Radar Chart */}
        <div className="flex-1">
          <ChartContainer
            config={chartConfig}
            className="mx-auto aspect-square h-60 w-80 lg:w-96"
          >
            <RadarChart
              data={healthData}
              margin={{
                top: 10,
                right: 10,
                bottom: 10,
                left: 10,
              }}
            >
              <ChartTooltip
                cursor={false}
                content={<ChartTooltipContent indicator="line" />}
              />
              <PolarAngleAxis
                dataKey="category"
                tick={({ x, y, textAnchor, index, ...props }) => {
                  const data = healthData[index];
                  return (
                    <text
                      x={x}
                      y={index === 0 ? Number(y) - 10 : y}
                      textAnchor={textAnchor}
                      fontSize={10}
                      fontWeight={500}
                      {...props}
                    >
                      <tspan className="fill-muted-foreground">
                        {data.category}
                      </tspan>
                    </text>
                  );
                }}
              />
              <PolarGrid />
              <Radar
                dataKey="score"
                fill="var(--color-score)"
                fillOpacity={0.6}
                stroke="var(--color-score)"
                strokeWidth={2}
              />
            </RadarChart>
          </ChartContainer>
        </div>

        {/* Footer */}
        <div className="mt-2">
          <div className="text-muted-foreground flex items-center justify-center gap-2 text-xs">
            <TrendingUp className="h-3 w-3" />
            <span>{t("excellent_financial_health")}</span>
          </div>
        </div>
      </div>
    </div>
  );
};

const featuresMessages = [
  {
    Icon: Brain,
    name: "t:home.ai_financial_coaching",
    description:
      "t:home.chat_with_our_intelligent_ai_advisor_for",
    href: "/questions",
    cta: "t:home.chat_with_ai",
    component: <AIChat />,
    className: "lg:col-span-1 lg:row-span-1 h-[420px]",
  },
  {
    Icon: Zap,
    name: "t:home.ask_moneko_ai_anything",
    description: "t:home.get_instant_helpful_answers_to_beginner_finance",
    href: "/questions",
    cta: "t:home.explore_platform",
    component: <TechStack />,
    className: "lg:col-span-1 lg:row-span-1 h-[420px]",
  },
  {
    Icon: TrendingUp,
    name: "t:home.portfolio_growth",
    description:
      "t:home.track_your_investment_portfolio_with",
    href: "/calculators/investment-calculator",
    cta: "t:home.view_analytics",
    component: <FinancialGrowth />,
    className: "lg:col-span-1 lg:row-span-1 h-[420px]",
  },
  {
    Icon: Target,
    name: "t:home.financial_health",
    description:
      "t:home.monitor_your_overall_financial_wellness_across",
    href: "/guides/how-to-calculate-net-worth",
    cta: "t:home.view_health",
    component: <FinancialHealth />,
    className: "lg:col-span-1 lg:row-span-1 h-[420px]",
  },
];

export function FeaturesBentoGrid() {
  const t = useT("home");
  const features = useLocalized(featuresMessages);
  return (
    <section className="relative z-10 px-4 py-24 sm:px-6 sm:py-32 lg:px-8">
      <div className="mx-auto max-w-7xl">
        {/* Section Header */}
        <div className="mb-16 text-center">
          <h2 className="text-foreground font-lato mb-6 text-4xl leading-tight font-bold sm:text-5xl md:text-6xl">
            {t("everything_you_need_for_financial_success")}
          </h2>
          <p className="text-muted-foreground font-lato mx-auto max-w-3xl text-xl leading-relaxed">
            {t("experience_comprehensive_financial_management")}
          </p>
        </div>

        {/* Bento Grid */}
        <BentoGrid className="border-border overflow-hidden rounded-3xl border lg:grid-cols-2 lg:grid-rows-2">
          {features.map((feature) => (
            <BentoCard
              key={feature.name}
              {...feature}
              className={feature.className}
            />
          ))}
        </BentoGrid>

        {/* Call to Action */}
        <div className="mt-16 text-center">
          <Button asChild size="lg" className="px-8 py-3 text-lg font-semibold">
            <Link to="/pricing">{t("get_started")}</Link>
          </Button>
          <p className="text-muted-foreground mt-4 text-sm">
            {t("free_forever_no_credit_card_required_start")}
          </p>
        </div>
      </div>
    </section>
  );
}
