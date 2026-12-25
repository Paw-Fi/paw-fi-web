/** Marks an address that the script below opened; it is removed again at once. */
export const FRESH_PAGE_PARAM = "fresh_page";

/**
 * A deployment replaces the files under /assets, but a copy of a page in the
 * CDN or the browser still names the old ones. When such a file is missing,
 * this opens the page once more past those copies.
 *
 * It asks for the current page first: only a newer version is a reason to
 * reload, not a file that an ad blocker or a lost connection kept away. The
 * first preloaded script tells the version, its name changes with every build.
 *
 * Text, because it has to run in the head before any file is needed.
 */
export const freshPageScript = `(() => {
  const param = ${JSON.stringify(FRESH_PAGE_PARAM)};
  const files = location.origin + "/assets/";
  // The router listens to history.replaceState; this change is not for it.
  const showAddress = (url) =>
    History.prototype.replaceState.call(history, history.state, "", url);

  let checkedAt = 0;
  const opened = new URL(location.href);
  if (opened.searchParams.has(param)) {
    // This page is already the second try.
    checkedAt = Date.now();
    opened.searchParams.delete(param);
    showAddress(opened.href);
  }

  let version;
  const readVersion = () =>
    (version ??= document
      .querySelector('link[rel="modulepreload"]')
      ?.getAttribute("href"));
  addEventListener("DOMContentLoaded", readVersion);

  const check = async () => {
    if (Date.now() - checkedAt < 60000) return;
    checkedAt = Date.now();
    const shown = location.href;
    const fresh = new URL(shown);
    fresh.searchParams.set(param, checkedAt);
    // The router may reload a page by itself; then it uses this address too.
    showAddress(fresh.href);
    try {
      const page = await fetch(fresh.href, {
        cache: "no-store",
        headers: { accept: "text/html" },
      });
      const html = page.ok ? await page.text() : "";
      if (html && readVersion() && !html.includes(version)) {
        location.replace(fresh.href);
        return;
      }
    } catch {
      // No connection: leave the page as it is.
    }
    if (location.href === fresh.href) showAddress(shown);
  };

  addEventListener("vite:preloadError", check);
  addEventListener(
    "error",
    ({ target }) => {
      const file =
        target?.tagName === "SCRIPT"
          ? target.src
          : target?.tagName === "LINK" && target.as !== "image"
            ? target.href
            : "";
      if (file.startsWith(files)) check();
    },
    true,
  );
  // The style sheet comes before this script and may have failed already.
  document.querySelectorAll('link[rel="stylesheet"]').forEach((link) => {
    if (!link.sheet && link.href.startsWith(files)) check();
  });
})();`;
