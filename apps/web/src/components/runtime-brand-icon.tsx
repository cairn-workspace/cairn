import type { HarnessRuntime } from '@cairn/shared';
import { cn } from 'cn';
import { Cpu, Plug, Sparkles, Terminal } from 'lucide-react';
import type { ComponentType, SVGProps } from 'react';
import { OAR_BRAND_ASSETS } from '../icons/oar-brands.js';

export type RuntimeMarkComponent = ComponentType<SVGProps<SVGSVGElement>>;

function normalizeBrandKey(runtime: string): string {
  const norm = runtime.trim().toLowerCase();
  if (norm === 'claude-code' || norm === 'claude code') return 'claude';
  if (norm === 'cairn') return 'pi';
  return norm;
}

export function RuntimeBrandIcon({
  runtime,
  size = 16,
  className,
}: {
  runtime: HarnessRuntime | string;
  size?: number;
  className?: string;
}) {
  const key = normalizeBrandKey(runtime);
  const asset = OAR_BRAND_ASSETS[key];
  if (asset !== undefined) {
    return (
      <span
        className={cn(
          'relative inline-flex aspect-square flex-none items-center justify-center',
          className,
        )}
        style={{ width: size, height: size }}
      >
        <img
          src={asset.light}
          alt=""
          aria-hidden="true"
          width={size}
          height={size}
          className="aspect-square size-full object-contain dark:hidden"
        />
        <img
          src={asset.dark}
          alt=""
          aria-hidden="true"
          width={size}
          height={size}
          className="hidden aspect-square size-full object-contain dark:block"
        />
      </span>
    );
  }

  if (key === 'morph') {
    return (
      <Sparkles
        aria-hidden="true"
        width={size}
        height={size}
        strokeWidth={1.75}
        className={className}
      />
    );
  }
  if (key === 'cybion') {
    return (
      <Cpu aria-hidden="true" width={size} height={size} strokeWidth={1.75} className={className} />
    );
  }
  if (key === 'dim') {
    return (
      <Terminal
        aria-hidden="true"
        width={size}
        height={size}
        strokeWidth={1.75}
        className={className}
      />
    );
  }
  return (
    <Plug aria-hidden="true" width={size} height={size} strokeWidth={1.75} className={className} />
  );
}

function makeOarImageMark(key: string): RuntimeMarkComponent {
  const asset = OAR_BRAND_ASSETS[key];
  return function OarBrandSvgMark({
    width = 16,
    height = 16,
    className,
    ...props
  }: SVGProps<SVGSVGElement>) {
    if (asset === undefined) {
      return (
        <Plug
          aria-hidden="true"
          width={width}
          height={height}
          strokeWidth={1.75}
          className={className}
          {...props}
        />
      );
    }
    return (
      <svg
        aria-hidden="true"
        width={width}
        height={height}
        viewBox="0 0 24 24"
        className={className}
        {...props}
      >
        <image href={asset.light} width="24" height="24" className="dark:hidden" />
        <image href={asset.dark} width="24" height="24" className="hidden dark:block" />
      </svg>
    );
  };
}

const RUNTIME_MARK_CACHE = new Map<string, RuntimeMarkComponent>();

export function runtimeBrandMarkFor(
  runtime: string | null | undefined,
): RuntimeMarkComponent | null {
  if (runtime == null || runtime.trim() === '') return null;
  const key = normalizeBrandKey(runtime);
  const cached = RUNTIME_MARK_CACHE.get(key);
  if (cached !== undefined) return cached;

  let mark: RuntimeMarkComponent | null = null;
  if (Object.hasOwn(OAR_BRAND_ASSETS, key)) {
    mark = makeOarImageMark(key);
  } else if (key === 'morph') {
    mark = Sparkles;
  } else if (key === 'cybion') {
    mark = Cpu;
  } else if (key === 'dim') {
    mark = Terminal;
  } else if (key === 'acp') {
    mark = Plug;
  }
  if (mark !== null) RUNTIME_MARK_CACHE.set(key, mark);
  return mark;
}
