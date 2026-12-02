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
const retry = document.getElementById("retry");
function show(state, title, detail) {
  document.body.dataset.state = state;
  document.getElementById("title").textContent = title;
  status.textContent = detail;
  retry.hidden = state !== "retry";
}
if (!/^[A-Za-z0-9_-]{43}(?![\\s\\S])/.test(token)) {
  show("invalid", "Check your link", "Copy the full link from your verification email, including everything after the #.");
  return;
}
async function verify() {
    show("pending", "Verifying your sender…", "Keep this tab open while we confirm your email address.");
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
        show("success", "Sender verified", "You can now forward receipts from this email address. You can close this tab.");
      } else if (result?.code === "VERIFICATION_LINK_EXPIRED") {
        show("expired", "This link has expired", "Request a new verification email in Moneko and open its link.");
      } else if (result?.code === "INVALID_VERIFICATION_LINK") {
        show("invalid", "This link is no longer valid", "Check your sender settings in Moneko. If this address is still pending, request a new verification email.");
      } else {
        throw new Error("Verification not confirmed");
      }
    } catch {
      show("retry", "Couldn’t confirm your sender", "Check your connection and try again from this tab.");
    }
}
function startWhenVisible() {
  if (document.prerendering || document.visibilityState !== "visible") return;
  document.removeEventListener("prerenderingchange", startWhenVisible);
  document.removeEventListener("visibilitychange", startWhenVisible);
  verify();
}
retry.addEventListener("click", () => { if (!retry.hidden) verify(); });
document.addEventListener("prerenderingchange", startWhenVisible);
document.addEventListener("visibilitychange", startWhenVisible);
startWhenVisible();
})();`;
  const scriptHash = createHash("sha256").update(script).digest("base64");
  const styleHash = createHash("sha256").update(styles).digest("base64");
  return new Response(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex, nofollow">
  <title>Verify your receipt sender | Moneko</title>
  <style>${styles}</style>
</head>
<body>
  <main>
    <header><strong>Moneko</strong><span>Receipt import</span></header>
    <div class="slip">
      <div class="mark" aria-hidden="true"><svg width="32" height="32" viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 8h20v16H6z M6 9l10 8L26 9" class="mail"/><path class="check" d="m7 16 6 6 12-13"/></svg></div>
      <div role="status" aria-atomic="true">
        <h1 id="title">Verify your sender</h1>
        <p id="status">Open the full link from your verification email in a browser with JavaScript enabled.</p>
      </div>
      <button id="retry" type="button" hidden>Try again</button>
    </div>
  </main>
  <script data-cfasync="false">${script}</script>
</body>
</html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; connect-src ${endpoint.origin}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}

// A self-contained receipt slip: no third-party fonts, images or trackers.
const styles = `
* { box-sizing: border-box }
body { margin: 0; min-height: 100vh; min-height: 100svh; display: grid; place-items: center; padding: 32px 20px; background: #e8eee8; color: #173b32; font: 1rem/1.55 system-ui, sans-serif }
main { width: min(100%, 32rem); position: relative; background: #fffef7; box-shadow: 0 14px 44px #173b3214; }
main::after { content: ''; position: absolute; inset: 100% 0 auto; height: 7px; background: linear-gradient(135deg,#fffef7 25%,transparent 25%) 0 0/14px 14px, linear-gradient(225deg,#fffef7 25%,transparent 25%) 0 0/14px 14px }
header,.slip { padding-inline: clamp(24px, 7vw, 48px) }
header { min-height: 80px; display: flex; align-items: center; justify-content: space-between; gap: 12px; border-bottom: 1px dashed #b9c9b9 }
strong { font-size: 1.4rem; letter-spacing: -.05em }
header span { font: .75rem/1.4 ui-monospace, monospace; color: #476254 }
.slip { padding-block: 36px 48px }
.mark { width: 58px; height: 58px; display: grid; place-items: center; color: #21573d; background: #e1efda; border-radius: 50% }
.check,[data-state=success] .mail { display: none }
[data-state=success] .check { display: inline }
[data-state=invalid] .mark,[data-state=expired] .mark,[data-state=retry] .mark { color: #854620; background: #f7e8d2 }
h1 { margin: 24px 0 10px; font: 500 clamp(2.2rem,6vw,3rem)/1.08 Georgia,serif; letter-spacing: -.045em; text-wrap: balance }
p { margin: 0; color: #465e53; max-width: 39ch }
button { margin-top: 24px; min-height: 44px; padding: 10px 24px; border: 0; border-radius: 6px; background: #184936; color: white; font: inherit; font-weight: 600; cursor: pointer }
button:hover { background: #0e3828 } button:focus-visible { outline: 3px solid #477955; outline-offset: 3px }
@media (prefers-reduced-motion:no-preference) { [data-state=pending] .mark { animation: pulse 1.4s ease-in-out 3 alternate } @keyframes pulse { to { opacity: .5 } } }
`;
