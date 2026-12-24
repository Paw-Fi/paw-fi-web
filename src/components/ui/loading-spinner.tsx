import { cn } from "@/lib/utils";
import { useT } from "@/i18n/react";

interface LoadingSpinnerProps {
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

export function LoadingSpinner({ size = 'lg', className = '' }: LoadingSpinnerProps) {
  const t = useT("common");
  const sizeClasses = {
    sm: 'w-6 h-6',
    md: 'w-10 h-10',
    lg: 'w-14 h-14'
  };

  return (
    <div 
      className={cn(
        "animate-spin rounded-full border-2 border-muted border-t-primary",
        sizeClasses[size],
        className
      )}
      role="status"
      aria-label={t("loading_2")}
    >
      <span className="sr-only">{t("loading")}</span>
    </div>
  );
}

export function FullPageLoader() {
  const t = useT("common");
  return (
    <div className="flex items-center justify-center min-h-screen bg-moneko-background">
      <div className="text-center space-y-4">
        <LoadingSpinner size="lg" className="mx-auto" />
        <p className="text-muted-foreground">{t("loading")}</p>
      </div>
    </div>
  );
}