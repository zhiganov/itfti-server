import dns from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';
import { boundedFetch } from '../rules/transport.js';

function blockedV4(address) {
  const [a, b] = address.split('.').map(Number);
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

// Block private and special-use addresses, including IPv4 translation prefixes.
export function isBlockedAddress(address) {
  if (net.isIPv4(address)) return blockedV4(address);
  const raw = address.replace(/^\[|\]$/g, '').split('%')[0];
  if (!net.isIPv6(raw)) return true;
  const v6 = new URL(`https://[${raw}]`).hostname.slice(1, -1);
  const hex = v6.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hex) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return blockedV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  // The URL parser canonicalizes expanded and dotted IPv6 before prefix checks.
  const v4Compatible = /^::(?:[0-9a-f]+(?::[0-9a-f]+)?)?$/;
  const v4Translated = /^::ffff:0:[0-9a-f]+:[0-9a-f]+$/;
  const nat64 = /^64:ff9b::(?:[0-9a-f]+(?::[0-9a-f]+)?)?$/;
  return v4Compatible.test(v6) || v4Translated.test(v6) || nat64.test(v6)
    || /^(64:ff9b:1:|2002:|fe[89ab]|f[cd])/.test(v6);
}

function pinnedLookup(host, addresses) {
  return (hostname, options, callback) => {
    const matches = options.family ? addresses.filter(({ family }) => family === options.family) : addresses;
    if (hostname !== host || matches.length === 0) return callback(new Error('No checked address for this connection.'));
    if (options.all) return callback(null, matches);
    const [{ address, family }] = matches;
    return callback(null, address, family);
  };
}

// DIDs and sign-in handles are attacker-influenced, and both the vendored resolver and
// the ATProto OAuth client fetch hosts they name. This refuses anything but public https hosts and never
// follows redirects. The vendored files stay untouched.
export function guardFetcher(fetcher = boundedFetch, lookup = dns.promises.lookup, createAgent = (options) => new Agent(options)) {
  return async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== 'https:') throw new Error('Only https addresses can be fetched.');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) throw new Error('Addresses given as an IP number cannot be fetched.');
    const addresses = await lookup(host, { all: true });
    if (!addresses.length || addresses.some((a) => isBlockedAddress(a.address))) {
      throw new Error('That address is not a public server.');
    }
    // Keep the requested hostname for Host, SNI and certificate verification.
    // The connection receives only the addresses just checked above.
    const dispatcher = createAgent({ connect: { lookup: pinnedLookup(host, addresses) } });
    try {
      return await fetcher(input, { ...init, redirect: 'error', dispatcher });
    } finally {
      // The caller may still be reading the response; close drains it.
      void dispatcher.close().catch(() => {});
    }
  };
}
