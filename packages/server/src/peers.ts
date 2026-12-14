// Fetching documents and files from other servers of the market.
//
// Anyone can put any URL in the registry, so every address is treated as
// hostile: only http(s), no redirects, a size limit, a time limit, and no
// connections to private or local addresses unless the operator allows them
// for development. The address is checked at the moment of connecting, so a
// host name that resolves differently on a second look gains nothing.
//
// What comes back is not trusted either: it goes through the same checks as an
// upload, and is kept only if its bytes hash to what was asked for.

import { lookup as dnsLookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import type { Readable } from 'node:stream';
import { serverBaseUrl } from '@effectors/protocol';

const PRIVATE = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback, and IPv4 addresses written the old way
  ['64:ff9b::', 96], // IPv4 through NAT64
  ['64:ff9b:1::', 48],
  ['100::', 64], // discard
  ['2001::', 32], // Teredo: IPv4 inside
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4: IPv4 inside
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(network, prefix, 'ipv6');
}

/** True for an address no public server should be reached at. */
export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  // An IPv4 address written as IPv6 is judged as the IPv4 address it is.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return PRIVATE.check(mapped[1]!, 'ipv4');
  return PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// Resolves a host name and refuses the connection when it leads somewhere private.
const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, '', 4);
    const blocked = addresses.find((entry) => isPrivateAddress(entry.address));
    if (blocked || addresses.length === 0) {
      return callback(new Error(`${hostname} resolves to an address that is not public`), '', 4);
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

export type FetchOptions = {
  /** Allow servers on private and local addresses. For development and tests only. */
  allowPrivate: boolean;
  /** How long the connection may stay silent, in milliseconds. */
  idleMs: number;
  /** How long the whole exchange may take, in milliseconds, however steadily the bytes trickle in. */
  totalMs: number;
  /** Ends the exchange when it aborts, whether the answer has come or its body is still being read. */
  signal?: AbortSignal;
};

/**
 * Asks one server for the bytes behind a hash. Resolves with the response
 * body as a stream, and the length the server announced for it if it did,
 * when the server has them, or null when it does not.
 */
export function fetchFromServer(
  announcedUrl: string,
  hash: string,
  options: FetchOptions,
): Promise<{ body: Readable; length: number | undefined } | null> {
  const base = serverBaseUrl(announcedUrl);
  if (!base) return Promise.resolve(null);
  const url = new URL(`api/blobs/${hash}`, base);
  // A literal address never goes through the lookup, so it is checked here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!options.allowPrivate && isIP(host) !== 0 && isPrivateAddress(host)) return Promise.resolve(null);

  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const deadline = setTimeout(() => request.destroy(new Error('took too long')), options.totalMs);
    const request = transport.get(
      url,
      {
        timeout: options.idleMs,
        headers: { accept: 'application/octet-stream' },
        ...(options.allowPrivate ? {} : { lookup: publicOnlyLookup }),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          resolve(null);
          return;
        }
        // The deadline keeps running while the caller reads the body.
        response.once('close', () => clearTimeout(deadline));
        const length = Number(response.headers['content-length']);
        resolve({ body: response, length: Number.isFinite(length) ? length : undefined });
      },
    );
    request.on('timeout', () => request.destroy(new Error('timed out')));
    request.on('error', () => {
      clearTimeout(deadline);
      resolve(null);
    });
  });
}

/** Seconds to wait before asking again for a hash nobody had, after `tries` failed rounds. */
export const retryDelay = (tries: number): number => Math.min(3600, 15 * 2 ** Math.min(tries, 10));
