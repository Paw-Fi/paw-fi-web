import receiptPhoto from "@assets/images/features/receipt.webp";
import importPoster from "@assets/images/features/poster-2.webp";
import currencyPoster from "@assets/images/features/poster-4.webp";
import walletsPoster from "@assets/images/features/poster-6.webp";
import chatPoster from "@assets/images/features/poster-1.webp";
import capturePoster from "@assets/images/features/poster-7.webp";
import siriPoster from "@assets/images/features/poster-siri.webp";
import chatVideo from "@assets/videos/mockups/1.mp4";
import importVideo from "@assets/videos/mockups/2.mp4";
import currencyVideo from "@assets/videos/mockups/4.mp4";
import walletsVideo from "@assets/videos/mockups/6.mp4";
import captureVideo from "@assets/videos/mockups/7.mp4";
import siriVideo from "@assets/videos/mockups/siri.mp4";

import type { FeatureSlug } from "./links";

export interface FeatureVideo {
  video: string;
  poster: string;
}

export interface FeaturePhoto {
  photo: string;
}

const chat = { video: chatVideo, poster: chatPoster };
const wallets = { video: walletsVideo, poster: walletsPoster };
const capture = { video: captureVideo, poster: capturePoster };
const siri = { video: siriVideo, poster: siriPoster };

/**
 * What the phone shows on each feature page. A page without an entry has no
 * matching recording (the recordings are all made on an iPhone) and shows the
 * app's home screen.
 */
export const FEATURE_MEDIA: Partial<
  Record<FeatureSlug, FeatureVideo | FeaturePhoto>
> = {
  "receipt-scanner": { photo: receiptPhoto },
  "voice-expense-tracker": siri,
  "widgets-and-siri": siri,
  "ai-expense-logging": chat,
  "bank-sync": wallets,
  wallets,
  "multi-currency": { video: currencyVideo, poster: currencyPoster },
  "import-export": { video: importVideo, poster: importPoster },
  "iphone-notification-capture": capture,
  "apple-pay-tracking": capture,
};
