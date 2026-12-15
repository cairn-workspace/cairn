import { type RuntimeBrand, runtimeBrandIcon, runtimeBrands } from '@botiverse/oar/brands';
import { cn } from 'cn';
import { resolveStoredTheme, type Theme } from '../theme.js';

const BRAND_REGISTRY: Readonly<Record<string, RuntimeBrand>> = runtimeBrands;

export function runtimeBrandIconUri(
  runtime: string,
  theme: Theme = resolveStoredTheme(),
): string | null {
  const brand = BRAND_REGISTRY[runtime];
  if (brand === undefined) return null;
  return runtimeBrandIcon(brand, theme);
}

export function runtimeDisplayName(runtime: string): string {
  const brand = BRAND_REGISTRY[runtime];
  return brand?.name ?? runtime;
}

export interface RuntimeBrandIconProps {
  runtime: string;
  theme?: Theme;
  className?: string;
}

export function RuntimeBrandIcon({ runtime, theme, className }: RuntimeBrandIconProps) {
  const resolvedTheme = theme ?? resolveStoredTheme();
  const uri = runtimeBrandIconUri(runtime, resolvedTheme);
  if (uri !== null) {
    return (
      <img
        src={uri}
        alt=""
        aria-hidden="true"
        data-slot="runtime-brand-icon"
        data-runtime={runtime}
        className={cn('size-3.5 flex-none object-contain', className)}
      />
    );
  }
  const initial = runtime.trim().slice(0, 1).toUpperCase() || '?';
  return (
    <span
      aria-hidden="true"
      data-slot="runtime-brand-icon"
      data-runtime={runtime}
      data-fallback="initial"
      className={cn(
        'inline-flex size-3.5 flex-none items-center justify-center text-caption leading-none font-medium text-content-secondary',
        className,
      )}
    >
      {initial}
    </span>
  );
}
