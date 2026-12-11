import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { isLoopbackAddress, normalizePeerAddress } from './request-origin.js';

const OWN_HOST = 'this-server';

function ownAddresses(): ReadonlySet<string> {
  const own = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) own.add(normalizePeerAddress(entry.address));
  }
  return own;
}

/**
 * Which computer a connection comes from, comparable between a runner's stream and a page's request: the server's own
 * computer for loopback or any of its own interface addresses, else the peer address. Null when the peer is unknown.
 */
export function peerHostOf(peer: string, own: ReadonlySet<string> = ownAddresses()): string | null {
  // `requestPeerOf` names a request whose forwarded chain holds only trusted hops by its nearest hop: a dev proxy on
  // this computer relaying a page that is open on this computer.
  const address = normalizePeerAddress(peer.replace(/^proxied:/, ''));
  if (isIP(address) === 0) return null;
  return isLoopbackAddress(address) || own.has(address) ? OWN_HOST : address;
}
