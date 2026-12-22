/**
 * GitHub IP allowlist for webhook endpoint protection.
 *
 * Fetches GitHub's webhook IP ranges from api.github.com/meta,
 * caches them with Cache API + in-memory, and checks incoming
 * requests against the allowlist.
 * Falls back to hardcoded ranges if the API is unreachable.
 */

// Hardcoded fallback — the `hooks` ranges of https://api.github.com/meta, checked 2026-12-22.
// Update periodically or rely on the live fetch.
const FALLBACK_CIDRS = [
  "9.234.98.160/28",
  "9.234.98.176/28",
  "9.234.106.48/28",
  "140.82.112.0/20",
  "185.199.108.0/22",
  "192.30.252.0/22",
  "143.55.64.0/20",
  "2a0a:a440::/29",
  "2606:50c0::/32",
];

const CACHE_KEY = "https://api.github.com/meta#hooks";
const CACHE_TTL_SECONDS = 3600; // 1 hour

/** In-memory cache for the current isolate lifetime */
let memCache: { cidrs: string[]; expiresAt: number } | null = null;

/** An address as a number, with the width of its family: 32 for IPv4, 128 for IPv6. */
interface Address {
  bits: 32 | 128;
  value: bigint;
}

/** Parse a dotted-decimal IPv4 address. Returns null when it is not one. */
function parseIPv4(text: string): bigint | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

/** Parse an IPv6 address, compressed or not. Returns null when it is not one. */
function parseIPv6(text: string): bigint | null {
  // A dotted-decimal tail (`::ffff:192.0.2.1`) stands for the last two groups.
  const tailStart = text.lastIndexOf(":") + 1;
  if (text.includes(".")) {
    const tail = parseIPv4(text.slice(tailStart));
    if (tail === null) return null;
    text = `${text.slice(0, tailStart)}${(tail >> 16n).toString(16)}:${(tail & 0xffffn).toString(16)}`;
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const [head, rest] = halves.map((half) => (half === "" ? [] : half.split(":")));
  let groups = head;
  if (rest) {
    const omitted = 8 - head.length - rest.length;
    if (omitted < 1) return null;
    groups = [...head, ...Array<string>(omitted).fill("0"), ...rest];
  }
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return null;
  return groups.reduce((value, group) => (value << 16n) | BigInt(`0x${group}`), 0n);
}

/**
 * Parse an IPv4 or IPv6 address. An IPv4-mapped IPv6 address (`::ffff:0:0/96`) is
 * returned as the IPv4 address it carries. Returns null when the text is neither.
 */
function parseAddress(text: string): Address | null {
  const v4 = parseIPv4(text);
  if (v4 !== null) return { bits: 32, value: v4 };
  const v6 = parseIPv6(text);
  if (v6 === null) return null;
  if (v6 >> 32n === 0xffffn) return { bits: 32, value: v6 & 0xffffffffn };
  return { bits: 128, value: v6 };
}

/** Check if an address falls in a CIDR of its own family. An unreadable CIDR matches nothing. */
function inCIDR(address: Address, cidr: string): boolean {
  const [base, prefix, ...extra] = cidr.split("/");
  const network = parseAddress(base);
  if (!network || network.bits !== address.bits) return false;
  if (extra.length > 0 || !/^\d{1,3}$/.test(prefix ?? "") || Number(prefix) > network.bits) return false;
  const hostBits = BigInt(network.bits - Number(prefix));
  return address.value >> hostBits === network.value >> hostBits;
}

/** Check if an IP address matches any of the given CIDRs. An unreadable address matches none. */
function ipMatchesCIDRs(ip: string, cidrs: string[]): boolean {
  const address = parseAddress(ip);
  return address !== null && cidrs.some((cidr) => inCIDR(address, cidr));
}

/**
 * Fetch GitHub webhook IP ranges, with Cache API + in-memory caching.
 * Falls back to hardcoded ranges on failure.
 */
async function getGitHubHookCIDRs(): Promise<string[]> {
  // 1. Check in-memory cache
  if (memCache && Date.now() < memCache.expiresAt) {
    return memCache.cidrs;
  }

  // 2. Check Cache API
  try {
    const cache = caches.default;
    const cached = await cache.match(CACHE_KEY);
    if (cached) {
      const data = (await cached.json()) as { hooks?: string[] };
      if (data.hooks?.length) {
        memCache = { cidrs: data.hooks, expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000 };
        return data.hooks;
      }
    }
  } catch {
    // Cache API may not be available in some environments
  }

  // 3. Fetch from GitHub
  try {
    const res = await fetch("https://api.github.com/meta", {
      headers: { "User-Agent": "github-rag-mcp" },
    });
    if (res.ok) {
      const data = (await res.json()) as { hooks?: string[] };
      if (data.hooks?.length) {
        // Store in Cache API
        try {
          const cache = caches.default;
          await cache.put(
            CACHE_KEY,
            new Response(JSON.stringify(data), {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": `max-age=${CACHE_TTL_SECONDS}`,
              },
            }),
          );
        } catch {
          // Cache write failure is non-fatal
        }

        memCache = { cidrs: data.hooks, expiresAt: Date.now() + CACHE_TTL_SECONDS * 1000 };
        return data.hooks;
      }
    }
  } catch {
    // Network failure — fall through to hardcoded
  }

  // 4. Fallback
  return FALLBACK_CIDRS;
}

/**
 * Check if the request comes from a GitHub webhook IP.
 * Returns true if allowed, false if blocked.
 *
 * Skips the check when CF-Connecting-IP is absent (local dev).
 */
export async function isGitHubWebhookIP(request: Request): Promise<boolean> {
  const clientIP = request.headers.get("CF-Connecting-IP");

  // Cloudflare sets the header on every request it proxies; only local dev
  // (wrangler dev) lacks it — allow through
  if (clientIP === null) return true;

  const cidrs = await getGitHubHookCIDRs();
  return ipMatchesCIDRs(clientIP, cidrs);
}
