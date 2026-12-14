'use client';

import { Info, OctagonX, TriangleAlert, X } from 'lucide-react';
import { RingSpinner } from './ring-spinner.js';

export function createToasterIcons() {
  return {
    success: <Info className="size-5 text-content-secondary" />,
    info: <Info className="size-5 text-content-secondary" />,
    warning: <TriangleAlert className="size-5 text-(--badge-attention)" />,
    error: <OctagonX className="size-5 text-destructive" />,
    loading: <RingSpinner className="size-5" />,
    close: <X className="size-4" />,
  };
}
