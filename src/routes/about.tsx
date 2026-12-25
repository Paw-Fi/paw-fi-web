"use client";

import { createFileRoute } from "@tanstack/react-router";
import { motion, type Variants } from "framer-motion";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { AmbientHaloLayout } from "@/layouts/ambient-halo-layout";
import { HomeHeader } from "@/components/index/header";
import { Footer } from "@/components/homepage/footer";
import { AppleDownloadButton } from "@/components/ui/apple-download-button";
import { AndroidDownloadButton } from "@/components/ui/android-download-button";
import { Entrance } from "@/components/ui/entrance";
import { usePrefersReducedMotion } from "@/hooks/use-prefers-reduced-motion";
import { cn } from "@/lib/utils";
import { useLocalized, useT } from "@/i18n/react";
import { getT, localizeSync } from "@/i18n/store";
import { pictureCopies } from "@/data/picture-copies.generated";
import monekoBlink from "@/assets/copies/images-about-moneko-blink.webp";

const heroIllustration = "/images/about/1.png";
const captureIllustration = "/images/about/2.png";
const spacesIllustration = "/images/about/3.png";
const pocketsIllustration = "/images/about/4.png";
const companionIllustration = "/images/about/5.png";

export const Route = createFileRoute("/about")({
  component: AboutPage,
  head: ({ match }) => {
  const t = getT(match.context.locale, "about");
  const teamMembers = localizeSync(match.context.locale, teamMembersMessages);
    const pageUrl = getCanonicalUrl("/about");
    const title = t("about_moneko_ai_our_story_mission_team");
    const description =
      t("moneko_ai_started_from_a_simple_question");
    const keywords =
      t("about_moneko_moneko_ai_moneko_team_ai");
    const imageUrl = "https://moneko.io/og-img.png";

    const meta = seo({
      title,
      description,
      keywords,
      image: imageUrl,
      url: pageUrl,
    });

    const structuredData = {
      "@context": "https://schema.org",
      "@graph": [
        {
          "@type": "Organization",
          "@id": "https://moneko.io/#organization",
          name: "Moneko",
          url: "https://moneko.io",
          logo: "https://moneko.io/icon.svg",
        },
        {
          "@type": "WebSite",
          "@id": "https://moneko.io/#website",
          name: "Moneko",
          url: "https://moneko.io",
          publisher: { "@id": "https://moneko.io/#organization" },
        },
        {
          "@type": "AboutPage",
          "@id": pageUrl,
          url: pageUrl,
          name: title,
          description: description,
          isPartOf: { "@id": "https://moneko.io/#website" },
          about: { "@id": "https://moneko.io/#organization" },
          breadcrumb: {
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: t("home"),
                item: "https://moneko.io",
              },
              {
                "@type": "ListItem",
                position: 2,
                name: t("about"),
                item: pageUrl,
              },
            ],
          },
          inLanguage: "en-US",
          primaryImageOfPage: imageUrl,
        },
        ...teamMembers.map((member) => ({
          "@type": "Person",
          name: member.name,
          jobTitle: member.role,
          worksFor: { "@id": "https://moneko.io/#organization" },
        })),
      ],
    };

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
      scripts: [
        {
          type: "application/ld+json",
          children: JSON.stringify(structuredData),
        },
      ],
    };
  },
});

const everydayQuestionsMessages = [
  "t:about.why_did_i_spend_more_this_month",
  "t:about.can_i_afford_a_more_expensive_apartment",
  "t:about.what_happens_if_i_save_another_300",
];

const teamMembersMessages = [
  {
    name: "t:about.alex_zhang",
    role: "t:about.finance_operations",
    imageUrl: "/images/about/profile-alex.png",
    bio: "t:about.advises_on_finance_accounting_and_operations",
  },
  {
    name: "t:about.sabina_shao",
    role: "t:about.product_design_brand",
    imageUrl: "/images/about/profile-sabina.png",
    bio: "t:about.leads_monekos_product_vision_user_experience_and",
  },
  {
    name: "t:about.yifan_lim",
    role: "t:about.engineering_ai",
    imageUrl: "/images/about/profile-yifan.png",
    bio: "t:about.leads_monekos_engineering_technical_architecture",
  },
];

function AboutPage() {
  const t = useT("about");
  const everydayQuestions = useLocalized(everydayQuestionsMessages);
  const teamMembers = useLocalized(teamMembersMessages);
  const prefersReducedMotion = usePrefersReducedMotion();

  const containerVariants: Variants = {
    hidden: { opacity: 0 },
    visible: {
      opacity: 1,
      transition: {
        staggerChildren: prefersReducedMotion ? 0 : 0.12,
        delayChildren: prefersReducedMotion ? 0 : 0.1,
      },
    },
  };

  const itemVariants: Variants = {
    hidden: { opacity: 0, y: prefersReducedMotion ? 0 : 24 },
    visible: {
      opacity: 1,
      y: 0,
      transition: {
        duration: prefersReducedMotion ? 0 : 0.6,
        ease: [0.16, 1, 0.3, 1],
      },
    },
  };

  return (
    <AmbientHaloLayout>
      <HomeHeader />

      <main className="min-h-screen pb-20">
        {/* Hero */}
        <section className="relative mx-auto max-w-4xl px-4 pt-24 pb-16 text-center md:pt-36 md:pb-24">
          <Entrance className="flex flex-col items-center">          
            <Entrance
              as="h1"
              y={24}
              duration={0.6}
              delay={0.1}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="text-foreground mb-8 text-4xl font-extrabold tracking-tight sm:text-5xl lg:text-6xl"
            >
              {t.rich("money_is_already_complicated_managing_it", [<span className="from-primary bg-linear-to-r to-purple-600 bg-clip-text text-transparent" />])}
            </Entrance>

            <Entrance
              y={24}
              duration={0.6}
              delay={0.22}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="mb-10 w-full max-w-3xl"
            >
              <img
                src={heroIllustration}
                srcSet={pictureCopies[heroIllustration].srcSet}
                sizes="(min-width: 768px) 768px, 100vw"
                alt={t("a_person_relaxing_with_coffee_while_the")}
                className="border-border/40 w-full rounded-3xl border shadow-lg"
                width={1536}
                height={645}
              />
            </Entrance>

            <Entrance
              y={24}
              duration={0.6}
              delay={0.34}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="text-muted-foreground max-w-3xl space-y-5 text-left text-base leading-relaxed sm:text-lg md:text-center"
            >
              <p>
                {t("moneko_ai_started_from_a_frustration_we")}
              </p>
              <p>
                {t("we_would_start_with_good_intentions_keep")}
              </p>
            </Entrance>

            {/* Pull-quote card */}
            <Entrance
              y={24}
              duration={0.6}
              delay={0.46}
              ease="cubic-bezier(0.16, 1, 0.3, 1)"
              className="border-border/50 bg-card/60 mt-14 w-full max-w-2xl rounded-3xl border p-8 shadow-xl backdrop-blur-md md:p-10"
            >
              <p className="text-muted-foreground mb-4 text-sm font-medium">
                {t("that_led_to_a_simple_question")}
              </p>
              <p className="text-foreground text-2xl font-bold tracking-tight sm:text-3xl">
                {t.rich("what_if_managing_money_required_less_managing", [<span className="from-primary bg-linear-to-r to-purple-600 bg-clip-text text-transparent" />])}
              </p>
              <p className="text-muted-foreground mt-4 text-sm font-semibold tracking-widest uppercase">
                {t("thats_where_moneko_began")}
              </p>
            </Entrance>
          </Entrance>
        </section>

        {/* Chapter: Something we'd actually use */}
        <StorySection
          variants={containerVariants}
          itemVariants={itemVariants}
          title={t("we_wanted_to_build_something_wed_actually")}
        >
          <p>
            {t("from_the_beginning_we_didnt_want_moneko")}
          </p>
          <p>
            {t("today_you_can_use_moneko_to_track")}
          </p>

          <motion.div
            variants={itemVariants}
            className="mx-auto mt-6 max-w-2xl"
          >
            <img
              src={captureIllustration}
              srcSet={pictureCopies[captureIllustration].srcSet}
              sizes="(min-width: 672px) 672px, 100vw"
              alt={t("expenses_flowing_into_moneko_from_a_receipt")}
              className="border-border/40 w-full rounded-3xl border shadow-lg"
              loading="lazy"
              width={1536}
              height={861}
            />
          </motion.div>

          <p>
            {t("we_also_wanted_moneko_to_work_for")}
          </p>

          <FeatureHighlight
            variants={itemVariants}
            image={spacesIllustration}
            imageAlt={t("two_people_adding_coins_to_a_shared")}
            title={t("moneko_spaces")}
          >
            {t("thats_why_we_built_moneko_spaces_you")}
          </FeatureHighlight>
        </StorySection>

        {/* Chapter: Budgeting without making your life about budgeting */}
        <StorySection
          variants={containerVariants}
          itemVariants={itemVariants}
          title={t("budgeting_without_making_your_life_about")}
        >
          <p>
            {t("we_like_the_idea_behind_zero_based")}
          </p>

          <FeatureHighlight
            variants={itemVariants}
            image={pocketsIllustration}
            imageAlt={t("the_moneko_cat_dropping_a_coin_into")}
            title={t("moneko_pockets")}
          >
            {t("moneko_pockets_let_you_set_money_aside")}
          </FeatureHighlight>

          <p>
            {t("over_time_we_realized_that_simply_showing")}
          </p>

          <motion.div
            variants={itemVariants}
            className="mx-auto mt-2 grid max-w-2xl items-center gap-6 sm:grid-cols-2"
          >
            <div className="flex flex-col items-end gap-3">
              {everydayQuestions.map((question, index) => (
                <div
                  key={question}
                  className={cn(
                    "bg-primary text-primary-foreground max-w-[85%] rounded-2xl rounded-tr-sm px-4 py-3 text-sm font-medium shadow-md sm:text-base",
                    index === 1 && "sm:mr-8",
                    index === 2 && "sm:mr-16",
                  )}
                >
                  &ldquo;{question}&rdquo;
                </div>
              ))}
            </div>
            <img
              src={companionIllustration}
              srcSet={pictureCopies[companionIllustration].srcSet}
              sizes="(min-width: 640px) 324px, 100vw"
              alt={t("the_moneko_cat_sleeping_on_top_of")}
              className="border-border/40 w-full rounded-3xl border shadow-lg"
              loading="lazy"
            />
          </motion.div>

          <p>
            {t("thats_the_bigger_direction_were_building_toward")}
          </p>
        </StorySection>

        {/* Chapter: Why the name */}
        <section className="mx-auto max-w-6xl px-4 py-16 md:py-24">
          <motion.div
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-80px" }}
            variants={containerVariants}
            className="grid items-center gap-10 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:gap-16"
          >
            <motion.div
              variants={itemVariants}
              className="border-border/50 from-primary/15 relative flex flex-col items-center justify-center overflow-hidden rounded-3xl border bg-linear-to-br via-purple-500/10 to-transparent p-10 text-center shadow-xl"
            >
              <img
                src={monekoBlink}
                alt={t("moneko_the_little_black_cat_mascot_blinking")}
                className="border-border/40 mb-6 h-36 w-36 rounded-3xl border object-cover shadow-lg"
                loading="lazy"
              />
              <div className="text-foreground flex flex-wrap items-center justify-center gap-2 text-2xl font-extrabold tracking-tight sm:text-3xl">
                <span>{t("money")}</span>
                <span className="text-muted-foreground font-normal">+</span>
                <span>{t("neko")}</span>
                <span className="text-muted-foreground font-normal">=</span>
                <span className="from-primary bg-linear-to-r to-purple-600 bg-clip-text text-transparent">
                  moneko
                </span>
              </div>
              <p className="text-muted-foreground mt-3 text-sm">
                {t("neko_japanese_for_cat")}
              </p>
            </motion.div>

            <div>
              <motion.h2
                variants={itemVariants}
                className="text-foreground mb-6 text-3xl font-bold tracking-tight sm:text-4xl"
              >
                {t("why_the_name_moneko")}
              </motion.h2>
              <motion.div
                variants={itemVariants}
                className="text-muted-foreground space-y-5 text-base leading-relaxed sm:text-lg"
              >
                <p>
                  {t.rich("moneko_comes_from_money_neko_the_japanese", [<strong className="text-foreground" />])}
                </p>
                <p>
                  {t("money_can_be_stressful_and_financial_software")}
                </p>
                <p>
                  {t("were_still_a_small_team_and_moneko")}
                </p>
                <p>
                  {t("were_going_to_keep_listening_experimenting_and")}
                </p>
              </motion.div>
            </div>
          </motion.div>
        </section>

        {/* Meet the team */}
        <section
          id="team"
          className="mx-auto max-w-6xl scroll-mt-24 px-4 py-16 md:py-24"
        >
          <motion.div
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-80px" }}
            variants={containerVariants}
          >
            <motion.div
              variants={itemVariants}
              className="mb-14 text-center"
            >
              <h2 className="text-foreground mb-4 text-3xl font-bold tracking-tight sm:text-4xl">
                {t("meet_the_team")}
              </h2>
              <p className="text-muted-foreground mx-auto max-w-2xl text-base leading-relaxed sm:text-lg">
                {t("were_the_small_team_behind_moneko_brought")}
              </p>
            </motion.div>

            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {teamMembers.map((member) => (
                <motion.div
                  key={member.name}
                  variants={itemVariants}
                  whileHover={prefersReducedMotion ? undefined : { y: -4 }}
                  className="group border-border/50 bg-card/70 rounded-3xl border p-8 text-center shadow-lg backdrop-blur-md transition-shadow duration-300 hover:shadow-xl"
                >
                  <img
                    src={member.imageUrl}
                    srcSet={pictureCopies[member.imageUrl].srcSet}
                    sizes="208px"
                    alt={t("at_moneko", { name: member.name, role: member.role })}
                    className="border-border/40 mx-auto mb-6 aspect-4/5 w-full max-w-52 rounded-2xl border object-cover object-top shadow-md"
                    loading="lazy"
                  />
                  <h3 className="text-foreground text-xl font-bold">
                    {member.name}
                  </h3>
                  <p className="text-primary mt-1 mb-4 text-sm font-semibold">
                    {member.role}
                  </p>
                  <p className="text-muted-foreground text-sm leading-relaxed">
                    {member.bio}
                  </p>
                </motion.div>
              ))}
            </div>
          </motion.div>
        </section>

        {/* Closing CTA */}
        <section className="mx-auto max-w-3xl px-4 pt-8 pb-8">
          <motion.div
            initial="hidden"
            whileInView="visible"
            viewport={{ once: true, margin: "-50px" }}
            variants={containerVariants}
            className="border-border/50 bg-card/70 rounded-3xl border p-10 text-center shadow-xl backdrop-blur-md"
          >
            <motion.h2
              variants={itemVariants}
              className="text-foreground mb-4 text-2xl font-bold tracking-tight sm:text-3xl"
            >
              {t("try_moneko_for_yourself")}
            </motion.h2>
            <motion.p
              variants={itemVariants}
              className="text-muted-foreground mx-auto mb-8 max-w-xl text-base leading-relaxed sm:text-lg"
            >
              {t("see_how_effortless_money_management_can_feel")}
            </motion.p>
            <motion.div
              variants={itemVariants}
              className="flex flex-col items-center justify-center gap-3 sm:flex-row"
            >
              <AppleDownloadButton />
              <AndroidDownloadButton />
            </motion.div>
          </motion.div>
        </section>
      </main>

      <Footer />
    </AmbientHaloLayout>
  );
}

interface StorySectionProps {
  title: string;
  variants: Variants;
  itemVariants: Variants;
  children: React.ReactNode;
}

function StorySection({
  title,
  variants,
  itemVariants,
  children,
}: StorySectionProps) {
  return (
    <section className="mx-auto max-w-3xl px-4 py-16 md:py-24">
      <motion.div
        initial="hidden"
        whileInView="visible"
        viewport={{ once: true, margin: "-80px" }}
        variants={variants}
      >
        <motion.h2
          variants={itemVariants}
          className="text-foreground mb-8 text-center text-3xl font-bold tracking-tight sm:text-4xl"
        >
          {title}
        </motion.h2>
        <motion.div
          variants={itemVariants}
          className="text-muted-foreground space-y-6 text-base leading-relaxed sm:text-lg"
        >
          {children}
        </motion.div>
      </motion.div>
    </section>
  );
}

interface FeatureHighlightProps {
  image: string;
  imageAlt: string;
  title: string;
  variants: Variants;
  children: React.ReactNode;
}

function FeatureHighlight({
  image,
  imageAlt,
  title,
  variants,
  children,
}: FeatureHighlightProps) {
  return (
    <motion.div
      variants={variants}
      className="border-border/50 bg-card/70 mt-4 overflow-hidden rounded-3xl border shadow-lg backdrop-blur-md"
    >
      <img
        src={image}
        srcSet={pictureCopies[image].srcSet}
        sizes="(min-width: 768px) 768px, 100vw"
        alt={imageAlt}
        className="w-full object-cover"
        loading="lazy"
      />
      <div className="p-6 sm:p-8">
        <h3 className="text-foreground mb-4 text-lg font-bold">{title}</h3>
        <p className="text-muted-foreground text-base leading-relaxed">
          {children}
        </p>
      </div>
    </motion.div>
  );
}
