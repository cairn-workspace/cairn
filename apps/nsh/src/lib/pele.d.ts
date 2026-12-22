declare module "pele" {
  export function detectType(text: string): string | null;
  export function render(
    text: string,
    options?: { fontFamily?: string; maxWidth?: number; idPrefix?: string },
  ): { svg: string; width: number; height: number };
}
