import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export type LookupAll = (host: string) => Promise<string[]>;

async function lookupAll(host: string): Promise<string[]> {
  return (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);
}

function machineAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((list) =>
    (list ?? []).map((entry) => entry.address.toLowerCase()),
  );
}

function isMachineAddress(address: string, own: readonly string[]): boolean {
  const lower = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (/^127\./.test(lower) || lower === '0.0.0.0' || lower === '::' || lower === '::1') return true;
  if (/^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(lower) || lower === '::ffff:0.0.0.0') return true;
  return own.includes(lower);
}

function originOf(text: string): { host: string; port: string } | null {
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    return {
      host: url.hostname.toLowerCase(),
      port: url.port || (url.protocol === 'http:' ? '80' : '443'),
    };
  } catch {
    return null;
  }
}

export async function isCairnPage(
  raw: string,
  cairnOrigins: readonly string[],
  resolve: LookupAll = lookupAll,
  own: readonly string[] = machineAddresses(),
): Promise<boolean> {
  const text = raw.trim().replace(/^(blob|filesystem):/i, '');
  if (!/^https?:\/\//i.test(text)) return false;
  const page = originOf(text);
  if (page === null) return true;
  const origins = cairnOrigins.flatMap((origin) => {
    const parsed = origin.trim() === '' ? null : originOf(origin.trim());
    return parsed === null ? [] : [parsed];
  });
  if (origins.some((origin) => origin.host === page.host && origin.port === page.port)) return true;
  if (!origins.some((origin) => origin.port === page.port)) return false;
  const bare = page.host.replace(/^\[|\]$/g, '');
  if (isIP(bare) !== 0 || bare === 'localhost' || bare.endsWith('.localhost')) {
    return isMachineAddress(bare, own);
  }
  const addresses = await resolve(bare).catch(() => null);
  return addresses === null || addresses.some((address) => isMachineAddress(address, own));
}
