import { Link } from '@tanstack/react-router'
import { useT } from "@/i18n/react";

export function NotFound({ children }: { children?: any }) {
  const t = useT("common");
  return (
    <div className="space-y-2 p-2">
      <div className="text-gray-600 dark:text-gray-400">
        {children || <p>{t("the_page_you_are_looking_for_does")}</p>}
      </div>
      <p className="flex items-center gap-2 flex-wrap">
        <button
          onClick={() => window.history.back()}
          className="bg-emerald-500 text-white px-2 py-1 rounded uppercase font-black text-sm"
        >
          {t("go_back_2")}
        </button>
        <Link
          to="/"
          className="bg-cyan-600 text-white px-2 py-1 rounded uppercase font-black text-sm"
        >
          {t("start_over")}
        </Link>
      </p>
    </div>
  )
}
