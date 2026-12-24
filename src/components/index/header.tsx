"use client";

import * as React from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Button } from "../ui/button";
import { DISCORD_URL } from "@/lib/external-links";
import { useAuth } from "@/contexts/auth-context";
import { UserAvatar } from "../ui/user-avatar";
import { MonekoIcon } from "../shared/moneko-icon";
import { Sheet, SheetContent, SheetHeader, SheetTrigger } from "../ui/sheet";
import {
  Menu,
  Zap,
  Wallet,
  Users,
  BrainCircuit,
  LayoutGrid,
  BookOpen,
  Calculator,
  DollarSign,
  History,
  LifeBuoy,
} from "lucide-react";
import {
  NavigationMenu,
  NavigationMenuContent,
  NavigationMenuItem,
  NavigationMenuLink,
  NavigationMenuList,
  NavigationMenuTrigger,
  navigationMenuTriggerStyle,
} from "@/components/ui/navigation-menu";
import { cn } from "@/lib/utils";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { solutionCategories } from "@/data/solutions";
import { useLocalized, useT } from "@/i18n/react";
import { LanguageSwitcher } from "@/components/language-switcher";

const featuresMessages = [
  {
    title: "t:feature-page.all_features",
    href: "/features",
    description: "t:feature-page.hub_title",
    icon: LayoutGrid,
  },
  {
    title: "t:common.whatsapp_assistant",
    href: "/features/whatsapp-assistant",
    description:
      "t:common.track_spending_naturally_via_text_voice_or",
    icon: Zap,
  },
  {
    title: "t:common.pockets_system",
    href: "/features/pockets-system",
    description:
      "t:common.modern_envelope_budgeting_give_every_dollar_a",
    icon: Wallet,
  },
  {
    title: "t:common.household_mode",
    href: "/features/household-mode",
    description: "t:common.manage_joint_finances_and_shared_bills_without",
    icon: Users,
  },
  {
    title: "t:common.ai_insights",
    href: "/features/ai-insights",
    description:
      "t:common.ask_can_i_afford_this_and_get",
    icon: BrainCircuit,
  },
];

const resourcesMessages = [
  {
    title: "t:common.how_it_works",
    href: "/how-it-works",
    description: "t:common.see_the_moneko_workflow_in_action",
    icon: LayoutGrid,
  },
  {
    title: "t:common.calculators",
    href: "/calculators",
    description: "t:common.free_tools_for_mortgage_loans_and_more",
    icon: Calculator,
  },
  {
    title: "t:common.pricing",
    href: "/pricing",
    description: "t:common.simple_plans_for_powerful_tools",
    icon: DollarSign,
  },
  {
    title: "t:common.help_center",
    href: "/help",
    description: "t:common.guides_tutorials_and_support_resources",
    icon: LifeBuoy,
  },
  {
    title: "t:common.changelog",
    href: "/changelog",
    description: "t:common.see_the_latest_product_updates_and_releases",
    icon: History,
  },
];

const solutionsMessages = [
  {
    title: "t:common.solutions_hub",
    href: "/solutions",
    description: "t:common.browse_all_budgeting_solution_guides",
    icon: BookOpen,
  },
  ...solutionCategories.map((category) => ({
    title: category.title,
    href: `/solutions/${category.slug}`,
    description: category.description,
    icon: BookOpen,
  })),
];

type PreservedSearchParams = Record<
  string,
  string | string[] | boolean | undefined
>;

const appendSearchString = (path: string, searchStr: string) => {
  const normalizedSearch = searchStr.startsWith("?")
    ? searchStr.slice(1)
    : searchStr;

  if (!normalizedSearch) return path;

  const hashIndex = path.indexOf("#");
  const pathWithoutHash = hashIndex === -1 ? path : path.slice(0, hashIndex);
  const hash = hashIndex === -1 ? "" : path.slice(hashIndex);
  const separator = pathWithoutHash.includes("?") ? "&" : "?";

  return `${pathWithoutHash}${separator}${normalizedSearch}${hash}`;
};

const buildPathWithSearch = (path: string, search: PreservedSearchParams) => {
  const params = new URLSearchParams();

  Object.entries(search).forEach(([key, value]) => {
    if (value === undefined) return;

    if (Array.isArray(value)) {
      value.forEach((item) => params.append(key, item));
      return;
    }

    params.set(key, String(value));
  });

  return appendSearchString(path, params.toString());
};

const parseSearchString = (searchStr: string): PreservedSearchParams => {
  const params = new URLSearchParams(
    searchStr.startsWith("?") ? searchStr.slice(1) : searchStr,
  );
  const search: PreservedSearchParams = {};

  params.forEach((value, key) => {
    const currentValue = search[key];

    if (currentValue === undefined) {
      search[key] = value;
      return;
    }

    if (Array.isArray(currentValue)) {
      search[key] = [...currentValue, value];
      return;
    }

    search[key] = [String(currentValue), value];
  });

  return search;
};

export const HomeHeader = () => {
  const t = useT("common");
  const features = useLocalized(featuresMessages);
  const resources = useLocalized(resourcesMessages);
  const solutions = useLocalized(solutionsMessages);
  const { user, isLoading } = useAuth();
  const navigate = useNavigate();
  const [isOpen, setIsOpen] = React.useState(false);
  const location = useRouterState({
    select: (state) => state.location,
  });
  const pathname = location.pathname;
  const preservedSearchStr = location.searchStr || "";
  const preservedSearch = React.useMemo(
    () => parseSearchString(preservedSearchStr),
    [preservedSearchStr],
  );
  const buildPreservedPath = React.useCallback(
    (path: string) => appendSearchString(path, preservedSearchStr),
    [preservedSearchStr],
  );
  const registerTrialPath = React.useMemo(
    () =>
      buildPathWithSearch("/register", {
        ...preservedSearch,
        trial: true,
        redirect: undefined,
        code: undefined,
      }),
    [preservedSearch],
  );
  const isPathActive = React.useCallback(
    (href: string) => pathname === href || pathname.startsWith(`${href}/`),
    [pathname],
  );
  const isFeaturesActive = features.some((item) => isPathActive(item.href));
  const isSolutionsActive =
    solutions.some((item) => isPathActive(item.href)) ||
    isPathActive("/solutions");
  const isResourcesActive =
    resources.some((item) => isPathActive(item.href));

  return (
    <header className="bg-background/95 md:bg-background/80 md:supports-[backdrop-filter]:bg-background/60 fixed top-0 right-0 left-0 z-50 border-b border-white/10 md:backdrop-blur-md">
      <div className="mx-auto flex max-w-7xl items-center justify-between px-4 py-3 sm:px-6 sm:py-4 lg:px-8">
        <div className="flex items-center gap-8">
          {/* Logo */}
          <MonekoIcon href={buildPreservedPath("/")} />

          {/* Desktop Navigation */}
          <NavigationMenu
            className="hidden md:flex"
            aria-label={t("main_navigation")}
          >
            <NavigationMenuList>
              <NavigationMenuItem>
                <NavigationMenuTrigger
                  className={cn(
                    "hover:text-foreground bg-transparent",
                    isFeaturesActive
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("features")}
                </NavigationMenuTrigger>
                <NavigationMenuContent>
                  <ul className="bg-background/95 border-border grid w-[400px] gap-3 rounded-xl border p-4 shadow-2xl md:w-[500px] md:grid-cols-2 lg:w-[600px] lg:backdrop-blur-3xl">
                    {features.map((feature) => (
                      <ListItem
                        key={feature.title}
                        title={feature.title}
                        href={buildPreservedPath(feature.href)}
                        icon={feature.icon}
                        isActive={isPathActive(feature.href)}
                      >
                        {feature.description}
                      </ListItem>
                    ))}
                  </ul>
                </NavigationMenuContent>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <NavigationMenuTrigger
                  className={cn(
                    "hover:text-foreground bg-transparent",
                    isSolutionsActive
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("solutions")}
                </NavigationMenuTrigger>
                <NavigationMenuContent>
                  <ul className="bg-background/95 border-border grid w-[400px] gap-3 rounded-xl border p-4 shadow-2xl md:w-[500px] md:grid-cols-2 lg:w-[600px] lg:backdrop-blur-3xl">
                    {solutions.map((solution) => (
                      <ListItem
                        key={solution.title}
                        title={solution.title}
                        href={buildPreservedPath(solution.href)}
                        icon={solution.icon}
                        isActive={isPathActive(solution.href)}
                      >
                        {solution.description}
                      </ListItem>
                    ))}
                  </ul>
                </NavigationMenuContent>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <Link
                  to="/how-it-works"
                  href={buildPreservedPath("/how-it-works")}
                  className={cn(
                    navigationMenuTriggerStyle(),
                    "hover:text-foreground bg-transparent",
                    isPathActive("/how-it-works")
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("how_it_works")}
                </Link>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <Link
                  to="/pricing"
                  href={buildPreservedPath("/pricing")}
                  className={cn(
                    navigationMenuTriggerStyle(),
                    "hover:text-foreground bg-transparent",
                    isPathActive("/pricing")
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("pricing")}
                </Link>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <NavigationMenuTrigger
                  className={cn(
                    "hover:text-foreground bg-transparent",
                    isResourcesActive
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("resources")}
                </NavigationMenuTrigger>
                <NavigationMenuContent>
                  <ul className="bg-background/95 border-border grid w-[400px] gap-3 rounded-xl border p-4 shadow-2xl md:w-[500px] md:grid-cols-2 lg:w-[600px] lg:backdrop-blur-3xl">
                    {resources.slice(1).map((resource) => (
                      <ListItem
                        key={resource.title}
                        title={resource.title}
                        href={buildPreservedPath(resource.href)}
                        icon={resource.icon}
                        isActive={isPathActive(resource.href)}
                      >
                        {resource.description}
                      </ListItem>
                    ))}
                    <li className="row-span-3 list-none">
                      <NavigationMenuLink asChild>
                        <a
                          href={DISCORD_URL}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="from-muted/50 to-muted hover:from-muted/70 hover:to-muted/80 flex h-full w-full flex-col justify-end rounded-md bg-gradient-to-b p-6 no-underline transition-all outline-none select-none focus:shadow-md"
                        >
                          <LayoutGrid className="h-6 w-6" />
                          <div className="mt-4 mb-2 text-lg font-medium">
                            {t("join_community")}
                          </div>
                          <p className="text-muted-foreground text-sm leading-tight">
                            {t("connect_with_other_moneko_users_on_discord")}
                          </p>
                        </a>
                      </NavigationMenuLink>
                    </li>
                  </ul>
                </NavigationMenuContent>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <Link
                  to="/blogs"
                  href={buildPreservedPath("/blogs")}
                  className={cn(
                    navigationMenuTriggerStyle(),
                    "hover:text-foreground bg-transparent",
                    isPathActive("/blogs")
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("blogs")}
                </Link>
              </NavigationMenuItem>

              <NavigationMenuItem>
                <Link
                  to="/download"
                  href={buildPreservedPath("/download")}
                   className={cn(
                    navigationMenuTriggerStyle(),
                    "hover:text-foreground bg-transparent",
                    isPathActive("/download")
                      ? "text-foreground"
                      : "text-muted-foreground",
                  )}
                >
                  {t("download")}
                </Link>
              </NavigationMenuItem>
            </NavigationMenuList>
          </NavigationMenu>
        </div>

        {/* Mobile Navigation */}
        <Sheet open={isOpen} onOpenChange={setIsOpen}>
          <SheetTrigger asChild className="md:hidden">
            <Button variant="ghost" size="icon" className="mr-2">
              <Menu className="h-5 w-5" />
              <span className="sr-only">{t("toggle_menu")}</span>
            </Button>
          </SheetTrigger>
          <SheetContent
            side="left"
            className="z-[100] w-[300px] overflow-y-auto rounded-r-3xl p-0 sm:w-[350px]"
          >
            <SheetHeader className="p-6 pb-2 text-left">
              <MonekoIcon href={buildPreservedPath("/")} />
            </SheetHeader>
            <nav className="flex flex-col px-4 pb-8">
              <Accordion type="single" collapsible className="w-full">
                <AccordionItem value="features" className="border-b-0">
                  <AccordionTrigger
                    className={cn(
                      "px-2 py-3 text-base font-medium hover:no-underline",
                      isFeaturesActive && "text-primary",
                    )}
                  >
                    {t("features")}
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="flex flex-col space-y-1 pl-2">
                      {features.map((item) => (
                        <MobileLink
                          key={item.href}
                          href={buildPreservedPath(item.href)}
                          setIsOpen={setIsOpen}
                          className={cn(
                            isPathActive(item.href) && "bg-accent text-primary",
                          )}
                        >
                          <item.icon
                            className={cn(
                              "mr-2 h-4 w-4",
                              isPathActive(item.href)
                                ? "text-primary"
                                : "text-muted-foreground",
                            )}
                          />
                          {item.title}
                        </MobileLink>
                      ))}
                    </div>
                  </AccordionContent>
                </AccordionItem>
                <AccordionItem value="solutions" className="border-b-0">
                  <AccordionTrigger
                    className={cn(
                      "px-2 py-3 text-base font-medium hover:no-underline",
                      isSolutionsActive && "text-primary",
                    )}
                  >
                    {t("solutions")}
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="flex flex-col space-y-1 pl-2">
                      {solutions.map((item) => (
                        <MobileLink
                          key={item.href}
                          href={buildPreservedPath(item.href)}
                          setIsOpen={setIsOpen}
                          className={cn(
                            isPathActive(item.href) && "bg-accent text-primary",
                          )}
                        >
                          <item.icon
                            className={cn(
                              "mr-2 h-4 w-4",
                              isPathActive(item.href)
                                ? "text-primary"
                                : "text-muted-foreground",
                            )}
                          />
                          {item.title}
                        </MobileLink>
                      ))}
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>

              <MobileLink
                href={buildPreservedPath("/how-it-works")}
                setIsOpen={setIsOpen}
                className={cn(
                  "px-2 py-3 text-base",
                  isPathActive("/how-it-works") && "bg-accent text-primary",
                )}
              >
                {t("how_it_works")}
              </MobileLink>
              <MobileLink
                href={buildPreservedPath("/pricing")}
                setIsOpen={setIsOpen}
                className={cn(
                  "px-2 py-3 text-base",
                  isPathActive("/pricing") && "bg-accent text-primary",
                )}
              >
                {t("pricing")}
              </MobileLink>

              <Accordion type="single" collapsible className="w-full">
                <AccordionItem value="resources" className="border-b-0">
                  <AccordionTrigger
                    className={cn(
                      "px-2 py-3 text-base font-medium hover:no-underline",
                      isResourcesActive && "text-primary",
                    )}
                  >
                    {t("resources")}
                  </AccordionTrigger>
                  <AccordionContent>
                    <div className="flex flex-col space-y-1 pl-2">
                      {resources.slice(1).map((item) => (
                        <MobileLink
                          key={item.href}
                          href={buildPreservedPath(item.href)}
                          setIsOpen={setIsOpen}
                          className={cn(
                            isPathActive(item.href) && "bg-accent text-primary",
                          )}
                        >
                          <item.icon
                            className={cn(
                              "mr-2 h-4 w-4",
                              isPathActive(item.href)
                                ? "text-primary"
                                : "text-muted-foreground",
                            )}
                          />
                          {item.title}
                        </MobileLink>
                      ))}
                      <a
                        href={DISCORD_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-muted-foreground hover:text-primary hover:bg-accent flex w-full items-center rounded-md p-2 text-sm font-medium transition-colors"
                      >
                        <LayoutGrid className="text-muted-foreground mr-2 h-4 w-4" />
                        {t("community")}
                      </a>
                    </div>
                  </AccordionContent>
                </AccordionItem>
              </Accordion>

              <MobileLink
                href={buildPreservedPath("/blogs")}
                setIsOpen={setIsOpen}
                className={cn(
                  "px-2 py-3 text-base",
                  isPathActive("/blogs") && "bg-accent text-primary",
                )}
              >
                {t("blogs")}
              </MobileLink>

              <Link
                to="/download"
                href={buildPreservedPath("/download")}
                onClick={() => setIsOpen(false)}
                className={cn(
                  "border-primary/30 bg-primary/10 text-primary hover:bg-primary/20 mx-2 mt-4 flex items-center justify-center rounded-xl border px-4 py-3 text-base font-semibold transition-colors",
                  isPathActive("/download") && "bg-primary/20",
                )}
              >
                {t("get_moneko")}
              </Link>

              <div className="mt-6 space-y-3 px-2">
                <LanguageSwitcher />
                {isLoading ? (
                  <Button className="w-full rounded-xl" size="lg" disabled>
                    {t("loading")}
                  </Button>
                ) : user ? (
                  <Button
                    onClick={() => {
                      setIsOpen(false);
                      navigate({ href: buildPreservedPath("/dashboard") });
                    }}
                    className="w-full rounded-xl"
                    size="lg"
                  >
                    {t("go_to_dashboard")}
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      setIsOpen(false);
                      navigate({ href: registerTrialPath });
                    }}
                    className="w-full rounded-xl dark:text-white"
                    size="lg"
                  >
                    {t("try_it_free_no_credit_card")}
                  </Button>
                )}
              </div>
            </nav>
          </SheetContent>
        </Sheet>

        {/* Desktop Actions */}
        <div className="hidden items-center gap-4 md:flex">
          <div className="hidden xl:block">
            <LanguageSwitcher iconOnly />
          </div>
          {isLoading ? (
            <div className="flex items-center gap-3">
              <Button variant="ghost" className="font-medium" disabled>
                {t("loading")}
              </Button>
              <Button
                className="rounded-full px-5 font-medium dark:text-white"
                disabled
              >
                {t("please_wait")}
              </Button>
            </div>
          ) : user ? (
            <div className="flex items-center gap-3">
              <UserAvatar
                size="sm"
                onClick={() =>
                  navigate({ href: buildPreservedPath("/dashboard") })
                }
                className="ring-background cursor-pointer ring-2 transition-transform hover:scale-105"
              />
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button
                onClick={() => navigate({ href: registerTrialPath })}
                className="rounded-full px-5 font-medium dark:text-white"
              >
                {t("try_it_free_no_credit_card")}
              </Button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
};

const ListItem = React.forwardRef<
  React.ElementRef<typeof Link>,
  Omit<React.ComponentPropsWithoutRef<typeof Link>, "children"> & {
    title: string;
    children: React.ReactNode;
    icon?: any;
    isActive?: boolean;
  }
>(({ className, title, children, icon: Icon, isActive, ...props }, ref) => {
  return (
    <li>
      <NavigationMenuLink asChild>
        <Link
          ref={ref}
          className={cn(
            "hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground group block space-y-1 rounded-md p-3 leading-none no-underline transition-colors outline-none select-none",
            isActive && "bg-accent/70",
            className,
          )}
          {...props}
        >
          <div
            className={cn(
              "group-hover:text-primary flex items-center gap-2 text-sm leading-none font-medium transition-colors",
              isActive && "text-primary",
            )}
          >
            {Icon && (
              <Icon
                className={cn(
                  "text-muted-foreground group-hover:text-primary h-4 w-4 transition-colors",
                  isActive && "text-primary",
                )}
              />
            )}
            {title}
          </div>
          <p className="text-muted-foreground mt-1 ml-6 line-clamp-2 text-sm leading-snug">
            {children}
          </p>
        </Link>
      </NavigationMenuLink>
    </li>
  );
});
ListItem.displayName = "ListItem";

function MobileLink({
  href,
  setIsOpen,
  children,
  className,
}: {
  href: string;
  setIsOpen: (v: boolean) => void;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Link
      to={href}
      href={href}
      onClick={() => {
        setIsOpen(false);
      }}
      className={cn(
        "text-muted-foreground hover:text-primary hover:bg-accent flex w-full cursor-pointer items-center rounded-md p-2 text-sm font-medium transition-colors",
        className,
      )}
    >
      {children}
    </Link>
  );
}
