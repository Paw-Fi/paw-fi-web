"use client";

import { useLocation } from "@tanstack/react-router";
import { useMemo } from "react";
import * as React from "react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "./breadcrumb";
import { useT } from "@/i18n/react";
import { LocalizedAnchor } from "@/i18n/anchor";

// Pages that should not show breadcrumbs
const NO_BREADCRUMB_PATHNAMES = ["/", "/intro", "/sign-in", "/sign-up"];

// Segments that should be combined with the previous segment in the breadcrumb
const COMBINED_PATHNAMES = ["lesson"];

// Messages for the URL segments of public pages; others are derived from the slug.
const SEGMENT_MESSAGES: Record<string, string> = {
  "guides": "crumb_guides",
  "auto-loan-calculator": "crumb_auto_loan_calculator",
  "compound-calculator": "crumb_compound_calculator",
  "investment-calculator": "crumb_investment_calculator",
  "mortgage-calculator": "crumb_mortgage_calculator",
  "retirement-calculator": "crumb_retirement_calculator",
  "saving-goals-calculator": "crumb_saving_goals_calculator",
  "401k-vs-ira-complete-comparison": "crumb_401k_vs_ira_complete_comparison",
  "complete-beginner-guide-to-investing": "crumb_complete_beginner_guide_to_investing",
  "financial-terms-glossary": "crumb_financial_terms_glossary",
  "how-much-do-i-need-to-retire": "crumb_how_much_do_i_need_to_retire",
  "how-much-house-can-i-afford": "crumb_how_much_house_can_i_afford",
  "how-to-calculate-debt-to-income-ratio": "crumb_how_to_calculate_debt_to_income_ratio",
  "how-to-calculate-emergency-fund": "crumb_how_to_calculate_emergency_fund",
  "how-to-calculate-net-worth": "crumb_how_to_calculate_net_worth",
  "how-to-calculate-take-home-pay": "crumb_how_to_calculate_take_home_pay",
  "should-i-pay-off-debt-or-save-first": "crumb_should_i_pay_off_debt_or_save_first",
  "what-will-my-house-payment-be": "crumb_what_will_my_house_payment_be",
  "when-will-i-reach-my-savings-goal": "crumb_when_will_i_reach_my_savings_goal",
};

// Interface for breadcrumb items
interface BreadcrumbItemData {
  label: string;
  href: string;
  isCurrentPage?: boolean;
}

export function BreadCrumbsHeader() {
  const t = useT("common");
  const location = useLocation();

  const showBreadcrumb = useMemo(
    () => !NO_BREADCRUMB_PATHNAMES.includes(location.pathname),
    [location],
  );

  // Generate breadcrumb items based on current path
  const breadcrumbItems = useMemo(() => {
    if (!showBreadcrumb) return [];

    const pathSegments = location.pathname.split("/").filter(Boolean);
    const items: BreadcrumbItemData[] = [{ label: t("home"), href: "/" }];

    let currentPath = "";

    // Special case handling for common sections
    if (pathSegments[0] === "calculators") {
      items.push({ label: t("calculators"), href: "/calculators" });
    } else if (pathSegments[0] === "learning") {
      items.push({ label: t("learning"), href: "/learning" });

      // If this is a learning path with a course and lesson
      if (pathSegments.length > 1 && pathSegments.includes("lesson")) {
        // Find the index of 'lesson'
        const lessonIndex = pathSegments.indexOf("lesson");

        if (lessonIndex > 1) {
          // The course name is before 'lesson'
          const courseName = pathSegments[lessonIndex - 1];
          items.push({
            label: courseName
              .replace(/-/g, " ")
              .replace(/\b\w/g, (char: string) => char.toUpperCase()),
            href: `/learning/${courseName}`,
          });
        }
      }
    } else if (pathSegments[0] === "author") {
      items.push({ label: t("author_dashboard"), href: "/author" });
    }

    // Skip segments we've already handled specially
    let startIndex = ["calculators", "learning", "author"].includes(
      pathSegments[0],
    )
      ? 1
      : 0;

    // If we've already added a course breadcrumb, skip the course segment
    if (pathSegments[0] === "learning" && pathSegments.includes("lesson")) {
      const lessonIndex = pathSegments.indexOf("lesson");
      if (lessonIndex > 1) {
        // Skip both the 'learning' and the course name segments
        startIndex = lessonIndex;
      }
    }

    // Process remaining segments with special handling for lesson paths
    for (let i = startIndex; i < pathSegments.length; i++) {
      const segment = pathSegments[i];

      // If this is a "lesson" segment, we'll combine it with the next segment
      if (COMBINED_PATHNAMES.includes(segment) && i + 1 < pathSegments.length) {
        // Skip adding this segment as a separate breadcrumb
        continue;
      }

      // Build the current path
      if (i === 0) {
        currentPath = `/${segment}`;
      } else if (i > 0 && COMBINED_PATHNAMES.includes(pathSegments[i - 1])) {
        // For paths like /learning/course-name/lesson/lesson-id
        // We want the href to be the full path up to this point
        currentPath = "/" + pathSegments.slice(0, i + 1).join("/");
      } else if (pathSegments[0] === "learning" && i === 1) {
        // Special case for course names under learning
        currentPath = `/learning/${segment}`;
      } else {
        currentPath += `/${segment}`;
      }

      // Get a user-friendly label for the segment
      const message = SEGMENT_MESSAGES[segment];
      let label = message
        ? t(message)
        : segment
            // Replace hyphens with spaces
            .replace(/-/g, " ")
            // Capitalize first letter of each word
            .replace(/\b\w/g, (char: string) => char.toUpperCase());

      // Special handling for lesson IDs (typically have format like "invest-L1")
      if (i > 0 && COMBINED_PATHNAMES.includes(pathSegments[i - 1])) {
        // Check if this is a lesson ID with a format like "something-L1"
        const lessonMatch = segment.match(/(.+)-(L\d+)$/);
        if (lessonMatch) {
          // Format as "Lesson 1: Something" instead of "Something L1"
          const [_, topicName, lessonNumber] = lessonMatch;
          const lessonNum = lessonNumber.substring(1); // Remove the 'L' prefix
          label = t("lesson", { lessonNum, value: topicName
            .replace(/-/g, " ")
            .replace(/\b\w/g, (char: string) => char.toUpperCase()) });
        }
      }

      // Special case for dynamic route parameters (starting with $)
      if (segment.startsWith("$")) {
        // For dynamic segments, try to get a more descriptive name based on the route
        const paramName = segment.substring(1);

        // Handle specific dynamic segments
        if (paramName === "courseId") {
          label = t("course");
        } else if (paramName === "lessonId") {
          label = t("lesson_2");
        } else if (paramName === "calculatorId") {
          label = t("calculator");
        } else {
          // Default handling for other dynamic segments
          label = paramName
            .replace(/-/g, " ")
            .replace(/\b\w/g, (char: string) => char.toUpperCase());
        }
      }

      items.push({
        label,
        href: currentPath,
        isCurrentPage: i === pathSegments.length - 1,
      });
    }

    return items;
  }, [location.pathname, showBreadcrumb, t]);
  
  if (!showBreadcrumb || breadcrumbItems.length === 0) return <></>;

  return (
    <Breadcrumb className="text-sm">
      <BreadcrumbList>
        {breadcrumbItems.map((item, index) => (
          <React.Fragment key={`${item.href}-${index}`}>
            <BreadcrumbItem>
              {item.isCurrentPage || index === breadcrumbItems.length - 1 ? (
                <BreadcrumbPage>{item.label}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink asChild>
                  <LocalizedAnchor href={item.href}>{item.label}</LocalizedAnchor>
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>
            {index < breadcrumbItems.length - 1 && <BreadcrumbSeparator />}
          </React.Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

export default BreadCrumbsHeader;
