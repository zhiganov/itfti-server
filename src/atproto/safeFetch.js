import dns from 'node:dns';
import net from 'node:net';
import { boundedFetch } from '../rules/transport.js';

function blockedV4(address) {
  const [a, b] = address.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

// True for loopback, private, link-local, unique-local, CGNAT and unspecified addresses.
export function isBlockedAddress(address) {
  if (net.isIPv4(address)) return blockedV4(address);
  const v6 = address.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (v6 === '::' || v6 === '::1') return true;
  const dotted = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) return blockedV4(dotted[1]);
  const hex = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return blockedV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return /^fe[89ab]/.test(v6) || /^f[cd]/.test(v6);
}

// DIDs and sign-in handles are attacker-influenced, and both the vendored resolver and
// the ATProto OAuth client fetch hosts they name. This refuses anything but public https hosts and never
// follows redirects. The vendored files stay untouched.
export function guardFetcher(fetcher = boundedFetch, lookup = dns.promises.lookup) {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== 'https:') throw new Error('Only https addresses can be fetched.');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) throw new Error('Addresses given as an IP number cannot be fetched.');
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address))) {
      throw new Error('That address is not a public server.');
    }
    return fetcher(input, { ...init, redirect: 'error' });
  };
}
