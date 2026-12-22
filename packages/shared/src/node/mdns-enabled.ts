export function isMdnsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.CAIRN_MDNS?.trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}
