import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSecureContext, type SecureContext } from 'node:tls';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const TAILSCALE_BIN_CANDIDATES = [
  'tailscale',
  '/usr/local/bin/tailscale',
  '/opt/homebrew/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
];

const CERT_REFRESH_BEFORE_EXPIRY_MS = 7 * 24 * 60 * 60 * 1000;
const TAILSCALE_CMD_TIMEOUT_MS = 5_000;
const OPENSSL_CMD_TIMEOUT_MS = 5_000;

export interface LanDirectTlsMaterial {
  readonly localCert: string;
  readonly localKey: string;
  readonly tailscaleDnsName?: string;
  readonly tailscaleCert?: string;
  readonly tailscaleKey?: string;
}

export interface ProvisionLanDirectTlsOptions {
  readonly hosts: readonly string[];
  readonly cacheDir?: string;
  readonly disableTailscale?: boolean;
  readonly exec?: (
    file: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<{ stdout: string; stderr: string }>;
}

async function defaultExec(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(file, [...args], {
    timeout: timeoutMs,
    encoding: 'utf8',
    maxBuffer: 2 * 1024 * 1024,
  });
  return { stdout, stderr };
}

function isIpv4(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number.parseInt(p, 10);
    return n >= 0 && n <= 255;
  });
}

function isIpv6(host: string): boolean {
  return host.includes(':');
}

function buildSanEntries(hosts: readonly string[]): string[] {
  const seen = new Set<string>();
  const sans: string[] = [];
  const add = (entry: string) => {
    if (!seen.has(entry)) {
      seen.add(entry);
      sans.push(entry);
    }
  };
  add('IP:127.0.0.1');
  add('DNS:localhost');
  for (const raw of hosts) {
    const h = raw.trim();
    if (!h) continue;
    if (isIpv4(h) || isIpv6(h)) {
      add(`IP:${h}`);
    } else if (/^[A-Za-z0-9.-]+$/.test(h)) {
      add(`DNS:${h}`);
    }
  }
  return sans;
}

async function readFreshCertPair(
  certPath: string,
  keyPath: string,
): Promise<{ cert: string; key: string } | null> {
  try {
    const [cert, key, stat] = await Promise.all([
      fs.readFile(certPath, 'utf8'),
      fs.readFile(keyPath, 'utf8'),
      fs.stat(certPath),
    ]);
    if (!cert.includes('BEGIN CERTIFICATE') || !key.includes('BEGIN')) return null;
    if (Date.now() - stat.mtimeMs > 60 * 24 * 60 * 60 * 1000 - CERT_REFRESH_BEFORE_EXPIRY_MS) {
      return null;
    }
    return { cert, key };
  } catch {
    return null;
  }
}

async function resolveTailscaleDnsName(
  execFn: NonNullable<ProvisionLanDirectTlsOptions['exec']>,
): Promise<string | null> {
  for (const bin of TAILSCALE_BIN_CANDIDATES) {
    try {
      const { stdout } = await execFn(bin, ['status', '--json'], TAILSCALE_CMD_TIMEOUT_MS);
      const parsed = JSON.parse(stdout) as {
        CertDomains?: unknown;
        Self?: { DNSName?: unknown; Online?: unknown };
      };
      const certDomains = Array.isArray(parsed.CertDomains)
        ? parsed.CertDomains.filter(
            (d): d is string => typeof d === 'string' && d.trim().length > 0,
          )
        : [];
      const rawDns = typeof parsed.Self?.DNSName === 'string' ? parsed.Self.DNSName : '';
      const dnsName = rawDns.trim().replace(/\.+$/, '');
      if (!dnsName) continue;
      if (certDomains.length === 0) return null;
      return dnsName;
    } catch {}
  }
  return null;
}

async function provisionTailscaleCert(
  dnsName: string,
  cacheDir: string,
  execFn: NonNullable<ProvisionLanDirectTlsOptions['exec']>,
): Promise<{ cert: string; key: string } | null> {
  const certPath = path.join(cacheDir, `${dnsName}.crt`);
  const keyPath = path.join(cacheDir, `${dnsName}.key`);
  const cached = await readFreshCertPair(certPath, keyPath);
  if (cached !== null) return cached;

  for (const bin of TAILSCALE_BIN_CANDIDATES) {
    try {
      await execFn(
        bin,
        ['cert', '--cert-file', certPath, '--key-file', keyPath, dnsName],
        TAILSCALE_CMD_TIMEOUT_MS,
      );
      const [cert, key] = await Promise.all([
        fs.readFile(certPath, 'utf8'),
        fs.readFile(keyPath, 'utf8'),
      ]);
      if (cert.includes('BEGIN CERTIFICATE') && key.includes('BEGIN')) {
        return { cert, key };
      }
    } catch {}
  }
  return null;
}

async function provisionLocalSanCert(
  hosts: readonly string[],
  cacheDir: string,
  execFn: NonNullable<ProvisionLanDirectTlsOptions['exec']>,
): Promise<{ cert: string; key: string }> {
  const sans = buildSanEntries(hosts);
  const hash = createHash('sha256').update(sans.join(',')).digest('hex').slice(0, 16);
  const certPath = path.join(cacheDir, `local-${hash}.crt`);
  const keyPath = path.join(cacheDir, `local-${hash}.key`);
  const cached = await readFreshCertPair(certPath, keyPath);
  if (cached !== null) return cached;

  const tmpSuffix = `${process.pid}-${Date.now()}`;
  const cnfPath = path.join(cacheDir, `openssl-${tmpSuffix}.cnf`);
  const cn = hosts.find((h) => h.trim().length > 0)?.trim() || 'localhost';
  const cnf = [
    '[req]',
    'prompt = no',
    'default_md = sha256',
    'distinguished_name = dn',
    'x509_extensions = v3_req',
    '[dn]',
    `CN = ${cn}`,
    '[v3_req]',
    'basicConstraints = CA:FALSE',
    'keyUsage = digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${sans.join(', ')}`,
    '',
  ].join('\n');

  await fs.writeFile(cnfPath, cnf, { mode: 0o600 });
  try {
    await execFn(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '90',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-config',
        cnfPath,
        '-extensions',
        'v3_req',
      ],
      OPENSSL_CMD_TIMEOUT_MS,
    );
    await fs.chmod(keyPath, 0o600).catch(() => {});
    const [cert, key] = await Promise.all([
      fs.readFile(certPath, 'utf8'),
      fs.readFile(keyPath, 'utf8'),
    ]);
    return { cert, key };
  } finally {
    await fs.unlink(cnfPath).catch(() => {});
  }
}

export async function provisionLanDirectTls(
  options: ProvisionLanDirectTlsOptions,
): Promise<LanDirectTlsMaterial> {
  const cacheDir = options.cacheDir ?? path.join(os.homedir(), '.cairn', 'lan-direct-tls');
  await fs.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const execFn = options.exec ?? defaultExec;

  let tailscaleDnsName: string | undefined;
  let tailscalePair: { cert: string; key: string } | null = null;
  if (!options.disableTailscale && process.env.CAIRN_DISABLE_TAILSCALE_TLS !== '1') {
    const dns = await resolveTailscaleDnsName(execFn);
    if (dns !== null) {
      tailscalePair = await provisionTailscaleCert(dns, cacheDir, execFn);
      if (tailscalePair !== null) {
        tailscaleDnsName = dns;
      }
    }
  }

  const localPair = await provisionLocalSanCert(options.hosts, cacheDir, execFn);
  return {
    localCert: localPair.cert,
    localKey: localPair.key,
    ...(tailscaleDnsName !== undefined && tailscalePair !== null
      ? {
          tailscaleDnsName,
          tailscaleCert: tailscalePair.cert,
          tailscaleKey: tailscalePair.key,
        }
      : {}),
  };
}

export function buildLanDirectTlsContexts(material: LanDirectTlsMaterial): {
  defaultContext: SecureContext;
  sniCallback: (servername: string, cb: (err: Error | null, ctx?: SecureContext) => void) => void;
} {
  const defaultContext = createSecureContext({
    cert: material.localCert,
    key: material.localKey,
  });
  const tailscaleContext =
    material.tailscaleCert !== undefined && material.tailscaleKey !== undefined
      ? createSecureContext({
          cert: material.tailscaleCert,
          key: material.tailscaleKey,
        })
      : null;

  const sniCallback = (
    servername: string,
    cb: (err: Error | null, ctx?: SecureContext) => void,
  ) => {
    if (
      tailscaleContext !== null &&
      material.tailscaleDnsName !== undefined &&
      servername.toLowerCase() === material.tailscaleDnsName.toLowerCase()
    ) {
      cb(null, tailscaleContext);
      return;
    }
    cb(null, defaultContext);
  };

  return { defaultContext, sniCallback };
}
