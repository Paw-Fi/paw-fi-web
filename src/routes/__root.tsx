import {
  Outlet,
  Scripts,
  createRootRouteWithContext,
} from "@tanstack/react-router";
import * as React from "react";
import { LocalizedHeadContent, useDocumentLanguage } from "@/i18n/head";
import {
  DEFAULT_LOCALE,
  getLocaleInfo,
  isUnlocalizedPath,
} from "@/i18n/locales";
import { useLanguageAfterEnglishOnlyArea, useT } from "@/i18n/react";
import type { RouterI18n } from "@/i18n/router";
import { namespacesForRoutes } from "@/i18n/store";
import { DefaultCatchBoundary } from "@/components/DefaultCatchBoundary";
import { NotFound } from "@/components/NotFound";
import appCss from "@/styles/main.css?url";
// Import ToastContainer dynamically to avoid SSR issues
import { lazy, Suspense } from "react";
const ToastContainer = lazy(() =>
  import("react-toastify").then((mod) => ({
    default: mod.ToastContainer,
  })),
);
import { AuthProvider } from "@/contexts/auth-context";
import { ClientOnly } from "@/components/client-only";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { HelmetProvider } from "@dr.pogodin/react-helmet";
import {
  MonekoCriticalResources,
  PerformanceHints,
} from "@/components/seo/critical-resources";
import {
  MonekoOrganizationData,
  MonekoWebsiteData,
} from "@/components/seo/structured-data";
import { Theme as RadixTheme } from "@radix-ui/themes";
import { useAuthQuerySync } from "@/hooks/use-auth-query-sync";
import { ThemeInitScript } from "@/components/theme/theme-init-script";
import ThemeSystemListener from "@/components/theme/theme-system-listener";
import { PublicQueryShell } from "@/providers/public-query-shell";
import { GoogleTagManager } from "@/components/google-tag-manager";
import { DownloadAttributionTracker } from "@/components/download-attribution-tracker";
import { freshPageScript } from "@/lib/fresh-page";

export const Route = createRootRouteWithContext<{ i18n: RouterI18n }>()({
  beforeLoad: async ({ context, location, matches }) => {
    const locale = isUnlocalizedPath(location.pathname)
      ? DEFAULT_LOCALE
      : context.i18n.locale;
    await context.i18n.load(
      locale,
      namespacesForRoutes(matches.map((match) => match.routeId)),
    );
    return { locale };
  },
  head: () => {
    return {
      meta: [
        {
          charSet: "utf-8",
        },
        {
          name: "viewport",
          content: "width=device-width, initial-scale=1",
        },
      ],
      links: [
        { rel: "stylesheet", href: appCss },

        {
          rel: "apple-touch-icon",
          sizes: "180x180",
          href: "/logo192.png", // Keep PNG for iOS compatibility
        },
        {
          rel: "icon",
          type: "image/webp",
          sizes: "192x192",
          href: "/logo192.webp",
        },
        {
          rel: "icon",
          type: "image/png",
          sizes: "192x192",
          href: "/logo192.png",
        },
        {
          rel: "icon",
          type: "image/webp",
          sizes: "32x32",
          href: "/logo192.webp",
        },
        {
          rel: "icon",
          type: "image/png",
          sizes: "32x32",
          href: "/logo192.png",
        },
        {
          rel: "icon",
          type: "image/webp",
          sizes: "16x16",
          href: "/logo192.webp",
        },
        {
          rel: "icon",
          type: "image/png",
          sizes: "16x16",
          href: "/logo192.png",
        },
        { rel: "manifest", href: "/manifest.json" },
        { rel: "icon", href: "/favicon.ico" },
        { rel: "shortcut icon", href: "/favicon.ico" },
      ],
    };
  },
  errorComponent: (props) => {
    return (
      <RootDocument>
        <DefaultCatchBoundary {...props} />
      </RootDocument>
    );
  },
  notFoundComponent: () => <NotFound />,
  component: RootComponent,
});

// Client-only component to run auth/query sync effects without SSR
function AuthSyncClientOnly() {
  useAuthQuerySync();
  return null;
}

function Toasts({ rtl }: { rtl: boolean }) {
  const t = useT("common");
  return (
    <ToastContainer
      aria-label={t("notifications_region")}
      position="top-right"
      autoClose={5000}
      hideProgressBar={false}
      newestOnTop={false}
      closeOnClick
      rtl={rtl}
      pauseOnFocusLoss
      draggable
      pauseOnHover
      theme="light"
    />
  );
}

function RootComponent() {
  useLanguageAfterEnglishOnlyArea();
  return (
    <RootDocument>
      <Outlet />
    </RootDocument>
  );
}

function RootDocument({ children }: { children: React.ReactNode }) {
  const language = getLocaleInfo(useDocumentLanguage());

  return (
    <html lang={language.htmlLang} dir={language.dir} suppressHydrationWarning>
      <head>
        {/* Cloudflare's Rocket Loader would run it too late without the mark. */}
        <script
          data-cfasync="false"
          dangerouslySetInnerHTML={{ __html: freshPageScript }}
        />
        <script
          async
          src="https://www.googletagmanager.com/gtag/js?id=G-KBNN5QXD4G"
        />
        <script
          dangerouslySetInnerHTML={{
            __html: `window.dataLayer = window.dataLayer || []; function gtag(){window.dataLayer.push(arguments);} gtag('js', new Date()); gtag('config', 'G-KBNN5QXD4G');`,
          }}
        />
        <PerformanceHints />
        <MonekoCriticalResources />
        <ThemeInitScript />
        <LocalizedHeadContent />
        <MonekoOrganizationData />
        <MonekoWebsiteData />
      </head>

      <body className="min-h-screen">
        <ClientOnly>
          <ThemeSystemListener />
        </ClientOnly>

        <HelmetProvider>
          <ErrorBoundary>
            <RadixTheme
              accentColor="purple"
              grayColor="slate"
              panelBackground="solid"
              radius="medium"
              scaling="100%"
            >
              <PublicQueryShell>
                <AuthProvider>
                  {/* Run auth/query sync only on the client to avoid SSR requiring QueryClient */}
                  <ClientOnly>
                    <AuthSyncClientOnly />
                  </ClientOnly>

                  <ClientOnly>
                    <GoogleTagManager gtmId="G-KBNN5QXD4G" />
                  </ClientOnly>

                  <ClientOnly>
                    <DownloadAttributionTracker />
                  </ClientOnly>

                  {/* Use ClientOnly wrapper to prevent hydration mismatches */}
                  <ClientOnly>
                    <Suspense fallback={null}>
                      <Toasts rtl={language.dir === "rtl"} />
                    </Suspense>
                  </ClientOnly>

                  {children}
                  {/* <TanStackRouterDevtools position="bottom-right" /> */}
                  {/* <ReactQueryDevtools buttonPosition="bottom-left" /> */}
                  <Scripts />
                </AuthProvider>
              </PublicQueryShell>
            </RadixTheme>
          </ErrorBoundary>
        </HelmetProvider>
      </body>
    </html>
  );
}
