import { createHash } from "node:crypto";

// Serve outside the marketing layout so analytics never see the bearer fragment.
export function senderVerificationPage(backendUrl: string): Response {
  const endpoint = new URL(
    "/functions/v1/email-import-sender-verify",
    backendUrl,
  );
  const script = `(() => {
const token = location.hash.slice(1);
history.replaceState(null, "", location.pathname);
const status = document.getElementById("status");
const actions = document.getElementById("actions");
const verify = document.getElementById("verify");
if (/^[A-Za-z0-9_-]{43}(?![\\s\\S])/.test(token)) {
  document.getElementById("open-app").href = "moneko://verify-email-sender#" + token;
  actions.hidden = false;
  status.textContent = "Open the Moneko app or verify here in your browser.";
  verify.addEventListener("click", async () => {
    if (verify.disabled) return;
    verify.disabled = true;
    status.textContent = "Verifying your receipt sender…";
    try {
      const response = await fetch(${JSON.stringify(endpoint.href).replaceAll("<", "\\u003c")}, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
        credentials: "omit",
        redirect: "error",
      });
      const result = await response.json();
      if (response.ok && result?.success === true) {
        status.textContent = "Your receipt sender is verified. You can return to Moneko.";
      } else if (result?.code === "VERIFICATION_LINK_EXPIRED") {
        status.textContent = "This link has expired. Request a new verification email in Moneko.";
      } else if (result?.code === "INVALID_VERIFICATION_LINK") {
        status.textContent = "This link is no longer valid. Request a new verification email in Moneko.";
      } else {
        throw new Error("Verification not confirmed");
      }
      actions.hidden = true;
    } catch {
      status.textContent = "We couldn't verify your receipt sender. Please try again.";
      verify.disabled = false;
    }
  });
} else {
  status.textContent = "This link is invalid. Open the full link in your verification email or request a new email in Moneko.";
}
})();`;
  const scriptHash = createHash("sha256").update(script).digest("base64");
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Verify your receipt sender | Moneko</title>
</head>
<body>
  <main>
    <h1>Verify your receipt sender</h1>
    <p id="status" role="status">Open the full link from your verification email in a browser with JavaScript enabled.</p>
    <div id="actions" hidden>
      <p><a id="open-app">Open Moneko</a></p>
      <button id="verify" type="button">Verify in this browser</button>
    </div>
    <noscript>Enable JavaScript and reopen the link in your verification email.</noscript>
  </main>
  <script data-cfasync="false">${script}</script>
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; connect-src ${endpoint.origin}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
