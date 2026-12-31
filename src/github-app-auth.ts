/**
 * Token for the Worker's own GitHub reads (issue #309).
 *
 * Used by the poller, the push webhook, and the admin repair endpoints. MCP tool
 * calls read GitHub with the signed-in user's OAuth token and do not come here.
 * Admin endpoint authentication does not come here either: it matches the
 * `ADMIN_TOKEN` header (`./admin-auth.ts`).
 *
 * Two modes, chosen by whether the `GITHUB_APP_PRIVATE_KEY` secret is registered:
 *
 * - Not registered: `GITHUB_TOKEN`, as before.
 * - Registered: an installation token of the organization-owned GitHub App. Any
 *   failure to obtain one is logged and thrown. There is no fallback to
 *   `GITHUB_TOKEN`: reads would keep succeeding on a personal account's token and
 *   hide that the App is not working. A registered but blank key is a failure too.
 *
 * Call it at each read instead of holding the result across a long run: while the
 * cached token is fresh it costs no request, and near expiry it renews.
 *
 * Subrequests: at most one successful token request per invocation, because an
 * invocation is far shorter than a token's hour. A failed request ends a cron
 * invocation at dispatch; after dispatch, it stands in for the read that did not
 * happen. The cron passes its run budget's `fetch`, which counts the request
 * (`./run-budget.ts`).
 */

import type { Env } from "./types.js";
import type { Fetcher } from "./run-budget.js";

export type GitHubReadEnv = Pick<
  Env,
  "GITHUB_TOKEN" | "GITHUB_APP_ID" | "GITHUB_APP_INSTALLATION_ID" | "GITHUB_APP_PRIVATE_KEY"
>;

/** A token this close to expiry is renewed rather than used. */
const RENEW_BEFORE_EXPIRY_MS = 5 * 60 * 1000;

/** GitHub refuses a JWT whose `exp` is more than 10 minutes ahead. */
const JWT_LIFETIME_SECONDS = 9 * 60;

/** `iat` is set back by this much so a fast local clock is not refused. */
const JWT_CLOCK_SKEW_SECONDS = 60;

interface CachedToken {
  appId: string;
  installationId: string;
  privateKey: string;
  token: string;
  expiresAt: number;
}

/**
 * Per-isolate memory only: the token is a credential, so it is not written to KV,
 * D1, or a Durable Object. Holds the resolved value and not the pending request,
 * because a Worker invocation cannot await I/O that another one started.
 */
let cached: CachedToken | undefined;

/** True when some credential for GitHub reads is configured, valid or not. */
export function hasGitHubReadCredential(env: GitHubReadEnv): boolean {
  return env.GITHUB_APP_PRIVATE_KEY !== undefined || Boolean(env.GITHUB_TOKEN);
}

/** Token for one GitHub read. Throws when the App is configured but unusable. */
export async function githubReadToken(
  env: GitHubReadEnv,
  fetcher: Fetcher = fetch,
): Promise<string> {
  if (env.GITHUB_APP_PRIVATE_KEY === undefined) return env.GITHUB_TOKEN;
  try {
    return await installationToken(env, env.GITHUB_APP_PRIVATE_KEY, fetcher);
  } catch (err) {
    // Logged here because some callers report a failed read without its cause.
    console.error(
      "GitHub App installation token unavailable (GITHUB_TOKEN is not used instead):",
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
}

async function installationToken(
  env: GitHubReadEnv,
  privateKey: string,
  fetcher: Fetcher,
): Promise<string> {
  const appId = env.GITHUB_APP_ID?.trim() ?? "";
  const installationId = env.GITHUB_APP_INSTALLATION_ID?.trim() ?? "";
  if (!/^\d+$/.test(appId) || !/^\d+$/.test(installationId)) {
    throw new Error(
      "GITHUB_APP_PRIVATE_KEY is set, but GITHUB_APP_ID or GITHUB_APP_INSTALLATION_ID is missing or not a number",
    );
  }

  if (
    cached &&
    cached.appId === appId &&
    cached.installationId === installationId &&
    cached.privateKey === privateKey &&
    cached.expiresAt - Date.now() > RENEW_BEFORE_EXPIRY_MS
  ) {
    return cached.token;
  }

  const jwt = await signAppJwt(appId, privateKey);
  const resp = await fetcher(
    `https://api.github.com/app/installations/${installationId}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "github-rag-mcp/0.1.0",
      },
      cache: "no-store",
    } as RequestInit,
  );
  if (!resp.ok) {
    throw new Error(
      `GitHub installation token request failed with ${resp.status}: ${(await resp.text()).slice(0, 200)}`,
    );
  }

  // The body holds the token from here on, so no part of it goes into an error.
  const body = (await resp.json().catch(() => null)) as {
    token?: unknown;
    expires_at?: unknown;
  } | null;
  const expiresAt = Date.parse(String(body?.expires_at));
  if (typeof body?.token !== "string" || body.token === "" || Number.isNaN(expiresAt)) {
    throw new Error("GitHub installation token response has no usable token or expires_at");
  }

  cached = { appId, installationId, privateKey, token: body.token, expiresAt };
  return body.token;
}

/** RS256 JWT that authenticates as the App itself. */
export async function signAppJwt(appId: string, privateKeyPem: string): Promise<string> {
  const key = await importPrivateKey(privateKeyPem);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value: object): string =>
    base64Url(new TextEncoder().encode(JSON.stringify(value)));
  const signingInput =
    `${encode({ alg: "RS256", typ: "JWT" })}.` +
    encode({ iat: now - JWT_CLOCK_SKEW_SECONDS, exp: now + JWT_LIFETIME_SECONDS, iss: appId });
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
}

/**
 * Import the PEM as downloaded from GitHub (PKCS#1, `RSA PRIVATE KEY`), or one
 * already converted to PKCS#8 (`PRIVATE KEY`). WebCrypto reads PKCS#8 only.
 *
 * Line breaks may be missing, CRLF, or literal `\n`, since the value passes
 * through a shell or a web form on its way to the secret. Errors never carry any
 * part of the key.
 */
async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const match = pem
    .replace(/\\r|\\n/g, "\n")
    .match(/-----BEGIN (RSA )?PRIVATE KEY-----([A-Za-z0-9+/=\s]+)-----END \1PRIVATE KEY-----/);
  if (!match) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is not an unencrypted RSA private key in PEM form");
  }
  try {
    const der = Uint8Array.from(atob(match[2].replace(/\s/g, "")), (c) => c.charCodeAt(0));
    return await crypto.subtle.importKey(
      "pkcs8",
      match[1] ? wrapPkcs1(der) : der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch {
    throw new Error("GITHUB_APP_PRIVATE_KEY could not be read as an RSA private key");
  }
}

/** PKCS#8 version 0, then AlgorithmIdentifier { rsaEncryption, NULL }. */
const PKCS8_RSA_HEADER = [
  0x02, 0x01, 0x00,
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
];

/** Wrap a PKCS#1 RSAPrivateKey in the PKCS#8 PrivateKeyInfo structure. */
function wrapPkcs1(pkcs1: Uint8Array): Uint8Array {
  const octetString = derElement(0x04, pkcs1);
  return derElement(0x30, Uint8Array.from([...PKCS8_RSA_HEADER, ...octetString]));
}

function derElement(tag: number, content: Uint8Array): Uint8Array {
  const length: number[] = [];
  for (let n = content.length; n > 0; n >>>= 8) length.unshift(n & 0xff);
  const header =
    content.length < 0x80 ? [tag, content.length] : [tag, 0x80 | length.length, ...length];
  return Uint8Array.from([...header, ...content]);
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
