import { Lock, ReceiptText, Rocket, Sparkles, WalletCards } from "lucide-react";

export function getCategoryIcon(iconName: string, className = "h-7 w-7") {
  switch (iconName) {
    case "rocket":
      return <Rocket className={className} />;
    case "receipt":
      return <ReceiptText className={className} />;
    case "wallet":
      return <WalletCards className={className} />;
    case "sparkles":
      return <Sparkles className={className} />;
    case "lock":
      return <Lock className={className} />;
    default:
      return <Rocket className={className} />;
  }
}
