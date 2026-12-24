import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

const TIMEOUT_MS = 5_000;
const MAX_BYTES = 16_384;

const special4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const)
  special4.addSubnet(network, prefix, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const special6 = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  special6.addSubnet(network, prefix, 'ipv6');

/** True only for globally routable unicast addresses. */
export function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !special4.check(address, 'ipv4');
  return family === 6 && global6.check(address, 'ipv6') && !special6.check(address, 'ipv6');
}

// Validates every resolved address and connects to the validated result, so DNS
// rebinding cannot redirect the fetch to an internal service.
const publicLookup = ((hostname, options, callback) =>
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (!error && (!addresses.length || !addresses.every((row) => publicAddress(row.address))))
      error = Object.assign(new Error('Client metadata host is not public.'), { code: 'ENOTPUBLIC' });
    if (error) callback(error, '', 0);
    else if (options.all) (callback as unknown as (error: null, rows: LookupAddress[]) => void)(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  })) as LookupFunction;

/** Fetches a Client ID Metadata Document; resolves undefined on any failure. */
export function fetchClientMetadata(url: URL): Promise<unknown> {
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(literal) && !publicAddress(literal)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const req = request(
      url,
      {
        headers: { Accept: 'application/json' },
        lookup: publicLookup,
        agent: false,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
      (res) => {
        if (res.statusCode !== 200 || !/^application\/([a-z.+-]*\+)?json\b/i.test(res.headers['content-type'] || '')) {
          res.destroy();
          resolve(undefined);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.destroy();
            resolve(undefined);
          } else chunks.push(chunk);
        });
        res.on('error', () => resolve(undefined));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            // eslint-disable-next-line no-catch-all/no-catch-all -- malformed documents are reported as unverifiable clients
          } catch {
            resolve(undefined);
          }
        });
      },
    );
    req.on('error', () => resolve(undefined));
    req.end();
  });
}
