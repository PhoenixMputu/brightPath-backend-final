import { isIP } from 'node:net';

/**
 * Express's "trust proxy" setting: how many proxies to trust, or which ones.
 * It decides `req.ip`, used by the rate limits (throttler, OTP limits) and
 * the logs.
 */
export type TrustProxy = number | string[];

/** Express's names for common private ranges. */
const NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

const MAX_HOPS = 10;

/**
 * Parses TRUST_PROXY:
 * - a number of proxies in front of the API: "0" (none, the default) or "1"
 *   for a single load balancer;
 * - or a comma-separated list of trusted proxy addresses or subnets, such as
 *   "10.0.0.0/8, loopback".
 *
 * "true" (trust every proxy) is refused: any client could then choose its own
 * IP with an X-Forwarded-For header and escape every per-IP limit.
 */
export function parseTrustProxy(value: string | undefined): TrustProxy {
  const trimmed = (value ?? '0').trim();
  if (/^\d+$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops > MAX_HOPS) {
      throw new Error(`TRUST_PROXY must be at most ${MAX_HOPS} proxies`);
    }
    return hops;
  }
  if (trimmed === 'true') {
    throw new Error(
      'TRUST_PROXY=true would let clients spoof their IP; give the number of proxies or their addresses',
    );
  }

  const entries = trimmed
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length === 0) {
    throw new Error('TRUST_PROXY must be a number or a list of addresses');
  }
  for (const entry of entries) {
    if (!isProxyAddress(entry)) {
      throw new Error(`TRUST_PROXY contains an invalid address: "${entry}"`);
    }
  }
  return entries;
}

/** An IP, an IP/prefix subnet, or one of Express's named ranges. */
function isProxyAddress(entry: string): boolean {
  if (NAMED_RANGES.has(entry)) return true;
  const [address, prefix, ...rest] = entry.split('/');
  const version = isIP(address);
  if (version === 0 || rest.length > 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d+$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}
