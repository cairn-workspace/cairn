export interface Bitmap {
  width: number;
  height: number;
  pixels: Buffer;
}
export function decodePng(buffer: Buffer): Bitmap;
