import { useState } from "react";

import { useT } from "@/i18n/react";

/**
 * Translated copy of TanStack Router's default error screen, which has its
 * English wording built in. Routes with their own error component keep it.
 */
export function RouteErrorScreen({ error }: { error: unknown }) {
  const t = useT("common");
  const [show, setShow] = useState(process.env.NODE_ENV !== "production");
  const message = error instanceof Error ? error.message : "";

  return (
    <div style={{ padding: ".5rem", maxWidth: "100%" }}>
      <div style={{ display: "flex", alignItems: "center", gap: ".5rem" }}>
        <strong style={{ fontSize: "1rem" }}>{t("route_error_title")}</strong>
        <button
          style={{
            appearance: "none",
            fontSize: ".6em",
            border: "1px solid currentColor",
            padding: ".1rem .2rem",
            fontWeight: "bold",
            borderRadius: ".25rem",
          }}
          onClick={() => setShow((open) => !open)}
        >
          {show ? t("route_error_hide") : t("route_error_show")}
        </button>
      </div>
      <div style={{ height: ".25rem" }} />
      {show ? (
        <div>
          <pre
            style={{
              fontSize: ".7em",
              border: "1px solid red",
              borderRadius: ".25rem",
              padding: ".3rem",
              color: "red",
              overflow: "auto",
            }}
          >
            {message ? <code>{message}</code> : null}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
