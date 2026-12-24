import logo from "@assets/images/icon.svg";
import { useQueryClient } from "@tanstack/react-query";
import { Link, Outlet, useNavigate } from "@tanstack/react-router";
import { CreditCard, LogOut, Settings } from "lucide-react";
import { toast } from "react-toastify";
import { ProtectedRouteSubscription } from "@/components/auth/ProtectedRouteSubscription";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { LanguageSwitcher } from "@/components/language-switcher";
import { UserAvatar } from "@/components/ui/user-avatar";
import { useAuth } from "@/contexts/auth-context";
import { getLocaleInfo } from "@/i18n/locales";
import { useLocale, useLocalized, useT } from "@/i18n/react";
import { useClaimGuestProfiles } from "./use-claim-guest-profiles";

export function AccountShell() {
  const { signOut } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const t = useT("account");

  // Lives above the sign-in guard so it survives the guard unmounting its
  // children while the session is closing.
  const handleSignOut = async () => {
    try {
      const result = await signOut();
      if (!result.success) return;

      clearChatStorage();
      toast.success(t("signed_out"));
      await navigate({ to: "/login", search: { redirect: undefined } });
      // Cleared after leaving, so no mounted screen refetches as signed out.
      setTimeout(() => queryClient.clear(), 100);
    } catch (error) {
      console.error("Error signing out:", error);
      toast.error(t("sign_out_failed"));
    }
  };

  return (
    <ProtectedRouteSubscription>
      <SignedInShell onSignOut={handleSignOut} />
    </ProtectedRouteSubscription>
  );
}

function SignedInShell({ onSignOut }: SignedInShellProps) {
  const { user } = useAuth();
  const t = useT("account");
  const { dir } = getLocaleInfo(useLocale());
  const navLinks = useLocalized(NAV_LINKS);
  const menuLinks = useLocalized(MENU_LINKS);
  useClaimGuestProfiles(user?.id);

  if (!user) return null;

  const name = user.user_metadata?.full_name || t("your_account");

  return (
    <div className="bg-moneko-background text-foreground flex min-h-screen flex-col font-sans">
      <header className="border-border bg-card/80 sticky top-0 z-40 border-b backdrop-blur">
        <div className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-8 px-4 sm:px-6">
          <Link to="/" className="flex h-16 items-center gap-2.5">
            <span className="bg-icon flex h-9 w-9 items-center justify-center rounded-xl">
              <img src={logo} alt="" className="h-6 w-6" />
            </span>
            <span className="text-lg font-bold tracking-tight">Moneko</span>
          </Link>

          <nav
            aria-label={t("nav_account")}
            className="border-border order-last -mx-4 flex w-[calc(100%+2rem)] justify-between gap-1 overflow-x-auto border-t px-3 sm:-mx-6 sm:w-[calc(100%+3rem)] sm:justify-start sm:px-4 md:order-none md:mx-0 md:w-auto md:border-t-0 md:px-0"
          >
            {navLinks.map((link) => (
              <Link
                key={link.to}
                to={link.to}
                activeOptions={{ exact: true }}
                className="text-muted-foreground hover:text-foreground aria-[current=page]:border-primary aria-[current=page]:text-foreground flex h-11 shrink-0 items-center border-b-2 border-transparent px-1 text-[13px] font-medium transition-colors sm:px-2.5 sm:text-sm md:h-16 md:px-3"
              >
                {link.label}
              </Link>
            ))}
          </nav>

          <div className="ms-auto flex items-center gap-1">
            <LanguageSwitcher iconOnly />
            <DropdownMenu dir={dir}>
              <DropdownMenuTrigger
                aria-label={t("open_account_menu")}
                className="focus-visible:ring-ring flex h-11 w-11 cursor-pointer items-center justify-center rounded-full transition-transform outline-none focus-visible:ring-2 active:scale-95"
              >
                <UserAvatar size="sm" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel className="font-normal">
                  <p className="truncate text-sm font-semibold">{name}</p>
                  <p className="text-muted-foreground truncate text-xs">
                    {user.email}
                  </p>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                {menuLinks.map(({ to, label, icon: Icon }) => (
                  <DropdownMenuItem key={to} asChild>
                    <Link to={to}>
                      <Icon aria-hidden className="h-4 w-4" />
                      {label}
                    </Link>
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onSignOut}>
                  <LogOut aria-hidden className="h-4 w-4 rtl:-scale-x-100" />
                  {t("sign_out")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>

      <main className="flex-1">
        <Outlet />
      </main>
    </div>
  );
}

/** Chat history is kept in this browser and must not outlive the session. */
function clearChatStorage() {
  Object.keys(localStorage)
    .filter((key) => /chat|conversation|message/.test(key))
    .forEach((key) => localStorage.removeItem(key));
  document.cookie =
    "moneko-guest-session=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;";
}

const MENU_LINKS = [
  {
    to: "/dashboard/user-settings",
    label: "t:account.account_settings",
    icon: Settings,
  },
  {
    to: "/dashboard/user-settings/membership",
    label: "t:account.membership",
    icon: CreditCard,
  },
] as const;

const NAV_LINKS = [
  { to: "/dashboard", label: "t:account.get_the_app" },
  { to: "/dashboard/user-settings", label: "t:account.nav_account" },
  { to: "/dashboard/user-settings/membership", label: "t:account.membership" },
] as const;

interface SignedInShellProps {
  onSignOut: () => void;
}
