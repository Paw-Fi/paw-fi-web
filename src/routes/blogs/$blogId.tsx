"use client";

import { Suspense, lazy, useMemo } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { motion } from "framer-motion";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowLeft,
  faClock,
  faTag,
  faX,
} from "@fortawesome/free-solid-svg-icons";
import {
  faTwitter,
  faFacebook,
  faLinkedin,
} from "@fortawesome/free-brands-svg-icons";
import { formatDate } from "@/utils/date-utils";
import { seo } from "@/utils/seo";
import { getCanonicalUrl } from "@/utils/canonical";
import { HomeHeader } from "@/components/index/header";
import { CompareWithChatGptButton } from "@/components/homepage/compare-with-chatgpt-button";
import { CTASection } from "@/components/homepage/v2/cta-section";
import { OptimizedImage } from "@/components/seo/optimized-image";
import { StructuredData } from "@/components/seo/structured-data";
import {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { findStaticBlogBySlug, loadStaticBlogs } from "@/lib/static-blogs";
import {
  fetchSubredditBlogBySlug,
  fetchSubredditBlogs,
} from "@/services/reddit-blog-service";
import { useLocale, useT } from "@/i18n/react";
import { getLocaleInfo } from "@/i18n/locales";
import { getT } from "@/i18n/store";

const Markdown = lazy(() =>
  import("@/components/ui/markdown").then((module) => ({
    default: module.Markdown,
  })),
);

export const Route = createFileRoute("/blogs/$blogId")({
  component: BlogDetailPage,
  loader: async ({ params }) => {
    try {
      const redditBlogs = await fetchSubredditBlogs();
      const redditBlog = redditBlogs.find(
        (blog) => blog.slug === params.blogId,
      );
      if (redditBlog) {
        return { blog: redditBlog, allBlogs: redditBlogs };
      }

      const fallbackRedditBlog = await fetchSubredditBlogBySlug(params.blogId);
      if (fallbackRedditBlog) {
        return { blog: fallbackRedditBlog, allBlogs: redditBlogs };
      }
    } catch (_error) {
      // Fall through to static content if Reddit API is unavailable.
    }

    const [staticBlogs, staticBlog] = await Promise.all([
      loadStaticBlogs(),
      findStaticBlogBySlug(params.blogId),
    ]);
    if (!staticBlog) {
      throw new Response("Not Found", { status: 404 });
    }

    return { blog: staticBlog, allBlogs: staticBlogs };
  },
  head: ({ match, loaderData }) => {
  const t = getT(match.context.locale, "blogs_blogId");
    const blog = loaderData?.blog;

    if (!blog) {
      return { title: t("blog_not_found") };
    }

    const title = blog.seo?.metaTitle || blog.title;
    const description = blog.seo?.metaDescription || blog.excerpt;
    const keywords =
      blog.seo?.keywords || blog.tags?.map((tag) => tag.name).join(", ") || "";
    const imageUrl = blog.coverImage;
    const pageUrl = getCanonicalUrl(`/blogs/${blog.slug}`);

    const meta = seo({
      title,
      description,
      keywords,
      image: imageUrl,
      url: pageUrl,
    });

    return {
      meta,
      links: [
        {
          rel: "canonical",
          href: pageUrl,
        },
      ],
    };
  },
});

function BlogDetailPage() {
  const t = useT("blogs_blogId");
  const locale = useLocale();
  const { blog, allBlogs } = Route.useLoaderData();
  const navigate = useNavigate();
  const pageUrl = getCanonicalUrl(`/blogs/${blog.slug}`);
  const relatedBlogs = useMemo(() => {
    const tagIds = blog.tags?.map((tag) => tag.id) || [];
    return allBlogs
      .filter(
        (candidate) =>
          candidate.id !== blog.id &&
          candidate.tags?.some((tag) => tagIds.includes(tag.id)),
      )
      .slice(0, 3);
  }, [allBlogs, blog]);

  // Calculate word count for schema
  const wordCount = blog.content.trim().split(/\s+/).length;

  // Share functionality
  const shareUrl = typeof window !== "undefined" ? window.location.href : "";

  const shareOnTwitter = () => {
    window.open(
      `https://x.com/intent/tweet?text=${encodeURIComponent(blog.title)}&url=${encodeURIComponent(shareUrl)}`,
      "_blank",
      "noopener,noreferrer",
    );
  };

  const shareOnFacebook = () => {
    window.open(
      `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`,
      "_blank",
      "noopener,noreferrer",
    );
  };

  const shareOnLinkedIn = () => {
    window.open(
      `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`,
      "_blank",
      "noopener,noreferrer",
    );
  };

  return (
    <div className="bg-moneko-background h-full w-full">
      <HomeHeader />
      <div className="fixed right-0 bottom-5 left-0 z-50 mx-auto flex w-full max-w-[92%] justify-center sm:bottom-8 sm:max-w-max">
        <CompareWithChatGptButton
          source="blog-budgeting-chatgpt-sticky"
          prompt={t("budgeting_prompt")}
          label={t("ask_chatgpt_why_moneko_makes_budgeting_easier")}
          labelClassName="truncate"
          className="border-primary/20 bg-background/90 hover:bg-background text-foreground group w-full rounded-full px-4 shadow-[0_8px_30px_rgba(var(--primary),0.2)] backdrop-blur-md transition-all duration-300 sm:w-auto sm:px-6"
        />
      </div>
      <div className="mx-auto max-w-4xl px-4 pt-28 pb-12 sm:px-6 lg:px-8">
        {/* Enhanced Article Schema with Financial Expert Knowledge */}
        <StructuredData
          type="article"
          data={{
            "@type": "Article",
            "@id": `https://moneko.io/blogs/${blog.slug}`,
            headline: blog.title,
            description: blog.excerpt,
            url: `https://moneko.io/blogs/${blog.slug}`,
            mainEntityOfPage: {
              "@type": "WebPage",
              "@id": `https://moneko.io/blogs/${blog.slug}`,
            },
            datePublished: blog.publishedAt,
            dateModified: blog.publishedAt,
            author: {
              "@type": "Person",
              name: blog.author.name,
              url: `https://moneko.io/about#${blog.author.id}`,
              jobTitle: blog.author.title,
              image: blog.author.avatar,
              knowsAbout: [
                t("personal_finance"),
                t("investment_strategy"),
                t("financial_planning"),
                t("portfolio_management"),
                t("financial_education"),
                t("risk_assessment"),
                t("retirement_planning"),
                t("asset_allocation"),
              ],
              hasCredential: blog.author.title.includes("CFA")
                ? t("chartered_financial_analyst")
                : blog.author.title.includes("CFP")
                  ? t("certified_financial_planner")
                  : t("financial_professional"),
            },
            image: {
              "@type": "ImageObject",
              url: blog.coverImage,
              width: 1200,
              height: 675,
            },
            publisher: {
              "@type": "Organization",
              name: "Moneko",
              url: "https://moneko.io",
              logo: {
                "@type": "ImageObject",
                url: "https://moneko.io/logo192.png",
                width: 192,
                height: 192,
              },
              sameAs: [
                "https://x.com/moneko_ai",
                "https://linkedin.com/company/moneko-ai",
                "https://facebook.com/moneko",
              ],
            },
            wordCount,
            timeRequired: t("pt_m", { readTime: blog.readTime }),
            educationalLevel: t("beginner"),
            isAccessibleForFree: true,
            inLanguage: "en-US",
            keywords:
              blog.seo?.keywords ||
              blog.tags?.map((tag) => tag.name).join(", ") ||
              "",
            articleSection: t("financial_education"),
            genre: t("educational_content"),
            audience: {
              "@type": "Audience",
              audienceType: t("financial_learners"),
            },
            teaches: blog.tags?.map((tag) => tag.name) || [],
            about:
              blog.tags?.map((tag) => ({
                "@type": "Thing",
                name: tag.name,
                sameAs: `https://moneko.io/blogs?tag=${tag.slug}`,
              })) || [],
            speakable: {
              "@type": "SpeakableSpecification",
              cssSelector: ["h1", "h2", "h3", ".prose p"],
            },
            potentialAction: {
              "@type": "ReadAction",
              target: `https://moneko.io/blogs/${blog.slug}`,
            },
          }}
        />

        {/* Enhanced Author Person Schema */}
        <StructuredData
          type="person"
          data={{
            "@type": "Person",
            "@id": `https://moneko.io/about#${blog.author.id}`,
            name: blog.author.name,
            jobTitle: blog.author.title,
            description: blog.author.bio,
            image: blog.author.avatar,
            url: `https://moneko.io/about#${blog.author.id}`,
            worksFor: {
              "@type": "Organization",
              name: "Moneko",
              url: "https://moneko.io",
              logo: "https://moneko.io/logo192.png",
            },
            knowsAbout: [
              t("personal_finance"),
              t("investment_strategy"),
              t("financial_planning"),
              t("portfolio_management"),
              t("financial_education"),
              t("risk_assessment"),
              t("retirement_planning"),
              t("asset_allocation"),
              t("budgeting"),
              t("debt_management"),
            ],
            expertise: blog.author.title,
            hasCredential: blog.author.title.includes("CFA")
              ? t("chartered_financial_analyst")
              : blog.author.title.includes("CFP")
                ? t("certified_financial_planner")
                : t("financial_professional"),
            alumniOf: blog.author.title.includes("CFA")
              ? t("cfa_institute")
              : undefined,
            memberOf: {
              "@type": "Organization",
              name: t("financial_planning_association"),
            },
          }}
        />

        {/* Organization Schema for Moneko */}
        <StructuredData
          type="organization"
          data={{
            "@type": "Organization",
            "@id": "https://moneko.io/#organization",
            name: "Moneko",
            alternateName: t("moneko_financial_education_platform"),
            description:
              t("ai_powered_financial_education_and_budgeting"),
            url: "https://moneko.io",
            logo: {
              "@type": "ImageObject",
              url: "https://moneko.io/logo192.png",
              width: 192,
              height: 192,
            },
            foundingDate: "2023",
            founder: {
              "@type": "Person",
              name: t("moneko_team"),
            },
            numberOfEmployees: "10-50",
            industry: t("financial_technology"),
            knowsAbout: [
              t("personal_finance_education"),
              t("ai_powered_financial_planning"),
              t("investment_education"),
              t("budgeting_tools"),
              t("financial_calculators"),
              t("retirement_planning"),
              t("emergency_fund_planning"),
            ],
            offers: [
              {
                "@type": "Service",
                name: t("financial_education_platform"),
                description:
                  t("comprehensive_financial_education_with_ai"),
              },
              {
                "@type": "Service",
                name: t("financial_calculators"),
                description:
                  t("interactive_calculators_for_retirement_mortgage"),
              },
            ],
            sameAs: [
              "https://x.com/moneko_ai",
              "https://linkedin.com/company/moneko-ai",
              "https://facebook.com/moneko",
            ],
            contactPoint: {
              "@type": "ContactPoint",
              contactType: t("customer_support"),
              email: "hello@moneko.io",
            },
          }}
        />

        {/* FAQ Schema for Common Financial Questions */}
        <StructuredData
          type="faq"
          data={[
            {
              question: t("what_is", { value: blog.title.toLowerCase().replace(/[?]/g, "") }),
              answer: blog.excerpt,
            },
            {
              question: t("how_can_moneko_help_with_financial_planning"),
              answer:
                t("moneko_provides_ai_powered_financial_education"),
            },
            {
              question: t("is_this_financial_advice_suitable_for_beginners"),
              answer:
                t("yes_all_moneko_content_is_designed_to"),
            },
          ]}
        />

        <StructuredData
          type="breadcrumb"
          data={[
            { name: t("blog"), url: getCanonicalUrl("/blogs") },
            { name: blog.title, url: pageUrl },
          ]}
        />

        {/* HowTo Schema for Financial Guides */}
        {blog.title.toLowerCase().includes("how") && (
          <StructuredData
            type="howto"
            data={{
              "@type": "HowTo",
              name: blog.title,
              description: blog.excerpt,
              image: blog.coverImage,
              totalTime: `PT${blog.readTime}M`,
              estimatedCost: {
                "@type": "MonetaryAmount",
                currency: "USD",
                value: "0",
              },
              supply: [
                {
                  "@type": "HowToSupply",
                  name: t("financial_calculator"),
                  requiredQuantity: "1",
                },
                {
                  "@type": "HowToSupply",
                  name: t("financial_information"),
                  requiredQuantity: "1",
                },
              ],
              tool: [
                {
                  "@type": "HowToTool",
                  name: t("moneko_financial_calculators"),
                  url: "https://moneko.io/calculators",
                },
              ],
              steps: [
                {
                  "@type": "HowToStep",
                  text: t("read_the_comprehensive_guide"),
                  name: t("learn_the_concepts"),
                },
                {
                  "@type": "HowToStep",
                  text: t("use_monekos_calculators_to_apply_the_concepts"),
                  name: t("apply_the_knowledge"),
                },
                {
                  "@type": "HowToStep",
                  text: t("track_your_progress_with_monekos_tools"),
                  name: t("monitor_results"),
                },
              ],
            }}
          />
        )}

        {/* EducationalOrganization Schema */}
        <StructuredData
          type="educationalorganization"
          data={{
            "@type": "EducationalOrganization",
            name: t("moneko_financial_education"),
            description:
              t("professional_financial_education_platform_with"),
            url: "https://moneko.io",
            logo: "https://moneko.io/logo192.png",
            hasCredential: [t("cfa_institute_member"), t("cfp_board_member")],
            educationalCredentialAwarded: t("financial_literacy_certificate"),
            offers: {
              "@type": "EducationalOccupationalProgram",
              name: t("personal_finance_mastery"),
              description:
                t("comprehensive_financial_education_covering"),
              provider: {
                "@type": "Organization",
                name: "Moneko",
              },
            },
          }}
        />

        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5 }}
        >
          <Breadcrumb className="mb-4">
            <BreadcrumbList>
              <BreadcrumbItem>
                <BreadcrumbLink asChild>
                  <Link to="/">{t("home")}</Link>
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                <BreadcrumbLink asChild>
                  <Link to="/blogs">{t("blog")}</Link>
                </BreadcrumbLink>
              </BreadcrumbItem>
              <BreadcrumbSeparator />
              <BreadcrumbItem>
                <BreadcrumbPage>{blog.title}</BreadcrumbPage>
              </BreadcrumbItem>
            </BreadcrumbList>
          </Breadcrumb>

          <div className="mb-8 flex flex-wrap gap-2">
            {blog.tags?.map((tag) => (
              <Link
                key={tag.id}
                to="/blogs"
                className="bg-primary/10 text-primary hover:bg-primary/20 inline-flex items-center rounded-full px-3 py-1 text-sm font-medium transition-colors"
              >
                <FontAwesomeIcon
                  icon={faTag}
                  className="mr-1.5 h-3 w-3"
                  aria-hidden="true"
                />
                {tag.name}
              </Link>
            ))}
          </div>

          <h1 className="text-foreground mb-6 text-3xl leading-tight font-bold md:text-4xl lg:text-5xl">
            {blog.title}
          </h1>

          <div className="border-border mb-8 flex flex-wrap items-center justify-between gap-4 border-b pb-6">
            <div className="flex items-center gap-4">
              <img
                src={blog.author.avatar}
                alt={blog.author.name}
                className="h-12 w-12 rounded-full"
              />
              <div>
                <p className="text-foreground font-medium">
                  {blog.author.name}
                </p>
                <p className="text-muted-foreground text-sm">
                  {blog.author.title}
                </p>
              </div>
            </div>

            <div className="text-muted-foreground flex items-center gap-4 text-sm">
              <div>{formatDate(blog.publishedAt, getLocaleInfo(locale).intl)}</div>
              <div className="flex items-center">
                <FontAwesomeIcon
                  icon={faClock}
                  className="mr-1.5"
                  aria-hidden="true"
                />
                <span>{t.rich("min_read", [], { readTime: blog.readTime })}</span>
              </div>
            </div>
          </div>

          <div className="relative mb-10 aspect-video w-full overflow-hidden rounded-2xl">
            <img
              src={blog.coverImage}
              alt={t("cover_image_for", { title: blog.title })}
              className="h-full w-full object-cover"
            />
            {!blog.hideCreditLabel && (
              <a
                href={blog.coverImage}
                target="_blank"
                rel="noopener noreferrer"
                className="bg-background/80 text-muted-foreground border-border absolute right-2 bottom-2 rounded-sm border px-2 py-1 text-xs backdrop-blur-sm"
              >
                {t("image_from_unsplash")}
              </a>
            )}
          </div>

          <article className="mx-auto max-w-none">
            <Suspense
              fallback={
                <div className="bg-muted/40 h-64 animate-pulse rounded-2xl" />
              }
            >
              <Markdown content={blog.content} className="prose-lg" />
            </Suspense>
          </article>

          <div className="border-border mt-12 flex flex-wrap items-center justify-between gap-4 border-t pt-6">
            <div className="flex items-center gap-4">
              <img
                src={blog.author.avatar}
                alt={blog.author.name}
                className="h-16 w-16 rounded-full"
              />
              <div>
                <p className="text-foreground font-medium">
                  {blog.author.name}
                </p>
                <p className="text-muted-foreground text-sm">
                  {blog.author.bio}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <span className="text-foreground text-sm font-medium">
                {t("share")}
              </span>
              <button
                onClick={shareOnTwitter}
                aria-label={t("share_on_x")}
                className="bg-muted text-muted-foreground hover:bg-muted/80 rounded-full p-2 transition-colors"
              >
                <FontAwesomeIcon
                  icon={faX}
                  className="h-4 w-4"
                  aria-hidden="true"
                />
              </button>
              <button
                onClick={shareOnFacebook}
                aria-label={t("share_on_facebook")}
                className="bg-muted text-muted-foreground hover:bg-muted/80 rounded-full p-2 transition-colors"
              >
                <FontAwesomeIcon
                  icon={faFacebook}
                  className="h-4 w-4"
                  aria-hidden="true"
                />
              </button>
              <button
                onClick={shareOnLinkedIn}
                aria-label={t("share_on_linkedin")}
                className="bg-muted text-muted-foreground hover:bg-muted/80 rounded-full p-2 transition-colors"
              >
                <FontAwesomeIcon
                  icon={faLinkedin}
                  className="h-4 w-4"
                  aria-hidden="true"
                />
              </button>
            </div>
          </div>
        </motion.div>

        {relatedBlogs.length > 0 && (
          <div className="mt-16">
            <h2 className="text-foreground mb-6 text-2xl font-bold">
              {t("related_articles")}
            </h2>
            <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {relatedBlogs.map((relatedBlog, index) => (
                <motion.div
                  key={relatedBlog.id}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.5, delay: index * 0.1 }}
                >
                  <Link
                    to="/blogs/$blogId"
                    params={{ blogId: relatedBlog.slug }}
                    resetScroll={true}
                    className="group bg-card block h-full overflow-hidden rounded-xl shadow-md transition-all hover:shadow-lg"
                  >
                    <div className="aspect-video overflow-hidden">
                      <OptimizedImage
                        src={relatedBlog.coverImage}
                        alt={t("cover_image_for", { title: relatedBlog.title })}
                        className="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        loading="lazy"
                      />
                    </div>
                    <div className="p-4">
                      <h3 className="text-foreground group-hover:text-primary mb-2 line-clamp-2 text-lg font-bold transition-colors">
                        {relatedBlog.title}
                      </h3>
                      <p className="text-muted-foreground line-clamp-2 text-sm">
                        {relatedBlog.excerpt}
                      </p>
                    </div>
                  </Link>
                </motion.div>
              ))}
            </div>
          </div>
        )}

        <CTASection />
      </div>
    </div>
  );
}
