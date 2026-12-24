import classNames from "classnames";
import { trackDownloadClick } from "@/lib/download-attribution";
import { PLAY_STORE_URL } from "@/lib/external-links";
import { useT } from "@/i18n/react";

export const AndroidDownloadButton = (props: {
  className?: string;
  onClick?: () => void;
}) => {
  const t = useT("common");
  return (
    <div className="flex shrink-0 items-center justify-center">
      <a
        href={PLAY_STORE_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => {
          trackDownloadClick("android");
          props.onClick?.();
        }}
        className={classNames(
          "inline-flex h-14 min-w-[12.25rem] shrink-0 items-center justify-center rounded-lg bg-black px-5 text-white transition-opacity hover:opacity-90 dark:bg-white dark:text-black",
          props.className,
        )}
      >
        <div className="mr-3 flex h-8 w-8 shrink-0 items-center justify-center">
          <svg viewBox="30 336.7 120.9 129.2" width="30">
            <path
              fill="#FFD400"
              d="M119.2,421.2c15.3-8.4,27-14.8,28-15.3c3.2-1.7,6.5-6.2,0-9.7  c-2.1-1.1-13.4-7.3-28-15.3l-20.1,20.2L119.2,421.2z"
            ></path>
            <path
              fill="#FF3333"
              d="M99.1,401.1l-64.2,64.7c1.5,0.2,3.2-0.2,5.2-1.3  c4.2-2.3,48.8-26.7,79.1-43.3L99.1,401.1L99.1,401.1z"
            ></path>
            <path
              fill="#48FF48"
              d="M99.1,401.1l20.1-20.2c0,0-74.6-40.7-79.1-43.1  c-1.7-1-3.6-1.3-5.3-1L99.1,401.1z"
            ></path>
            <path
              fill="#3BCCFF"
              d="M99.1,401.1l-64.3-64.3c-2.6,0.6-4.8,2.9-4.8,7.6  c0,7.5,0,107.5,0,113.8c0,4.3,1.7,7.4,4.9,7.7L99.1,401.1z"
            ></path>
          </svg>
        </div>
        <div className="min-w-0 text-left leading-none">
          <div className="text-xs leading-4 whitespace-nowrap">{t("get_it_on")}</div>
          <div className="font-sans text-xl leading-6 font-semibold whitespace-nowrap">
            {t("google_play")}
          </div>
        </div>
      </a>
    </div>
  );
};
