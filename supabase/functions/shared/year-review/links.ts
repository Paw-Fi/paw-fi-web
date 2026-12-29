// Where the yearly email leads. On Dev that is the developer's computer:
// Production knows neither the accounts nor the tokens of Dev.
import { resolveEmailLanguage } from "../email-language.ts";

/** The development project, or a Supabase on this computer. Never Production. */
const DEV_HOSTS = [
  "qbuynyxyemigtnvdujts.supabase.co",
  "127.0.0.1",
  "localhost",
  "kong",
];

export const isDevProject = (): boolean =>
  DEV_HOSTS.includes(new URL(Deno.env.get("SUPABASE_URL")!).hostname);

/** The review itself. It asks to sign in and then opens exactly there. */
export function yearReviewLink(year: number, language: string | null): string {
  const url = new URL(
    `/year-in-review/${year}`,
    isDevProject() ? "http://127.0.0.1:3000" : "https://dashboard.moneko.io",
  );
  url.searchParams.set("from", "email");
  url.searchParams.set("lang", resolveEmailLanguage(language));
  return url.toString();
}

/** The page for people. The token says nothing about the account. */
export function yearReviewUnsubscribePage(token: string): string {
  const website = isDevProject() && Deno.env.get("APP_URL");
  const url = new URL("/unsubscribe", website || "https://moneko.io");
  url.searchParams.set("token", token);
  return url.toString();
}
