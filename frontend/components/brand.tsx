import { cn } from "@/lib/cn";

/**
 * Northvault mark: a compass rose with a round counter — "due north, under
 * seal". Drawn with even-odd fill so the center is a true cut-out.
 */
export function BrandMark({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <svg
      className={cn("brand-mark", className)}
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.25" y="1.25" width="29.5" height="29.5" rx="8.5" stroke="currentColor" strokeWidth="1.75" />
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M16 5.2 19.05 12.55 26.8 13.3 20.95 18.45 22.75 26 16 21.95 9.25 26 11.05 18.45 5.2 13.3 12.95 12.55 16 5.2Zm0 8.9a1.9 1.9 0 1 0 0 3.8 1.9 1.9 0 0 0 0-3.8Z"
      />
    </svg>
  );
}

export function Brand({
  className,
  markSize = 28,
  showTagline = false,
}: {
  className?: string;
  markSize?: number;
  showTagline?: boolean;
}) {
  return (
    <span className={cn("brand", className)}>
      <BrandMark size={markSize} />
      <span className="brand-text">
        <span className="brand-name">Northvault</span>
        {showTagline ? <span className="brand-tagline">Private document vault</span> : null}
      </span>
    </span>
  );
}
