/**
 * Consent step and signed, browser-bound state for /oauth/authorize (issue #302).
 *
 * Anyone can name a redirect URI (DCR registration, or a Client ID Metadata
 * Document), and GitHub returns an already-authorized user to the callback without
 * showing anything. So nothing reaches GitHub until the user has seen the client
 * and the redirect URI host on a page of this Worker and approved it, and the
 * callback accepts only a `state` this Worker signed for the same browser.
 *
 * Every token is `v1.<payload>.<mac>`: base64url JSON and an HMAC-SHA256 over
 * `v1.<payload>`, keyed by HKDF from GITHUB_CLIENT_SECRET, so no further secret has
 * to be provisioned. The payload names its kind (the consent page's token and the
 * GitHub `state` are not interchangeable), carries SHA-256 of the browser cookie
 * and an expiry. Nothing is stored server side.
 */
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { isClientMetadataUrl } from "./client-metadata.js";

/** Where the consent page is served (GET) and the decision posted (POST). */
export const CONSENT_PATH = "/oauth/consent";

/** One cookie per browser, shared by concurrent flows, so one tab does not end another. */
export const BROWSER_COOKIE = "__Host-github-rag-mcp-oauth";
const BROWSER_COOKIE_MAX_AGE_S = 3600;

/** How long a consent page, and then a GitHub round trip, may take. */
export const TOKEN_TTL_S = 600;

export type TokenKind = "consent" | "github";

export interface TokenPayload {
  k: TokenKind;
  /** base64url SHA-256 of the browser cookie value. */
  b: string;
  /** Expiry, seconds since the epoch. */
  e: number;
  r: AuthRequest;
  /** Client name as the client supplied it, for the consent page only. */
  n?: string;
}

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function signingKey(secret: string): Promise<CryptoKey> {
  if (!secret) throw new Error("GITHUB_CLIENT_SECRET is not set");
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle
      .importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"])
      .then((material) =>
        crypto.subtle.deriveKey(
          {
            name: "HKDF",
            hash: "SHA-256",
            salt: new Uint8Array(0),
            info: encoder.encode("github-rag-mcp oauth state v1"),
          },
          material,
          { name: "HMAC", hash: "SHA-256", length: 256 },
          false,
          ["sign", "verify"],
        ),
      );
    keys.set(secret, key);
  }
  return key;
}

export async function bindingOf(cookieValue: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(cookieValue))));
}

export async function signToken(secret: string, payload: TokenPayload): Promise<string> {
  const body = `v1.${base64url(encoder.encode(JSON.stringify(payload)))}`;
  const mac = await crypto.subtle.sign("HMAC", await signingKey(secret), encoder.encode(body));
  return `${body}.${base64url(new Uint8Array(mac))}`;
}

/**
 * The payload of a token this Worker signed, of the expected kind, unexpired and
 * bound to this browser's cookie. Null for anything else, without saying why.
 */
export async function verifyToken(
  secret: string,
  token: string | null,
  kind: TokenKind,
  cookieValue: string | null,
  now: number = Date.now(),
): Promise<TokenPayload | null> {
  if (!token || !cookieValue) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  try {
    const valid = await crypto.subtle.verify(
      "HMAC",
      await signingKey(secret),
      fromBase64url(parts[2]),
      encoder.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1]))) as TokenPayload;
    if (payload.k !== kind || typeof payload.e !== "number" || payload.e * 1000 <= now) return null;
    if (payload.b !== (await bindingOf(cookieValue))) return null;
    return payload;
  } catch {
    return null;
  }
}

export function readBrowserCookie(request: Request): string | null {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === BROWSER_COOKIE && value.join("=")) return value.join("=");
  }
  return null;
}

/** The browser's existing cookie value, or a new one. */
export function browserCookieValue(request: Request): string {
  return readBrowserCookie(request) ?? base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** SameSite=Lax: GitHub's redirect to the callback is a top-level GET, which carries it. */
export function browserCookieHeader(value: string): string {
  return `${BROWSER_COOKIE}=${value}; Max-Age=${BROWSER_COOKIE_MAX_AGE_S}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export interface RedirectDescription {
  /** What the page names as the destination host. */
  host: string;
  /** loopback = a program on this computer; app = a non-http(s) scheme. */
  kind: "loopback" | "web" | "app";
}

export function describeRedirect(redirectUri: string): RedirectDescription {
  const url = new URL(redirectUri);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { host: url.host || url.protocol.replace(/:$/, ""), kind: "app" };
  }
  const name = url.hostname.toLowerCase();
  const loopback =
    name === "localhost" || name.endsWith(".localhost") || name === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(name);
  return { host: url.host, kind: loopback ? "loopback" : "web" };
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** No framing (clickjacking), no caching, no Referer carrying the token onward. */
export const PAGE_SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

const STYLE = `
:root { color-scheme: light dark; --fg: #1f2328; --muted: #59636e; --bg: #ffffff; --line: #d1d9e0; --warn-bg: #fff8c5; --warn-line: #d4a72c; --accent: #1f883d; }
@media (prefers-color-scheme: dark) { :root { --fg: #f0f6fc; --muted: #9198a1; --bg: #0d1117; --line: #3d444d; --warn-bg: #272115; --warn-line: #9e6a03; --accent: #238636; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, sans-serif; }
main { max-width: 34rem; margin: 3rem auto; padding: 0 16px; }
h1 { font-size: 1.4rem; margin: 0 0 1rem; }
dl { border: 1px solid var(--line); border-radius: 6px; padding: 0.75rem 1rem; margin: 1rem 0; }
dt { color: var(--muted); font-size: 0.85rem; margin-top: 0.5rem; }
dt:first-child { margin-top: 0; }
dd { margin: 0; overflow-wrap: anywhere; }
.host { font-size: 1.25rem; font-weight: 600; }
.note { color: var(--muted); font-size: 0.85rem; }
.warning { background: var(--warn-bg); border: 1px solid var(--warn-line); border-radius: 6px; padding: 0.75rem 1rem; }
form { display: flex; gap: 0.75rem; margin-top: 1.5rem; }
button { font: inherit; padding: 0.4rem 1rem; border-radius: 6px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
button[value="approve"] { background: var(--accent); border-color: var(--accent); color: #ffffff; }
`;

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function renderConsentPage(payload: TokenPayload, token: string): string {
  const { clientId, redirectUri } = payload.r;
  const redirect = describeRedirect(redirectUri);
  const name = payload.n ? escapeHtml(payload.n) : "An unnamed client";
  const client = isClientMetadataUrl(clientId)
    ? `<dt>Client ID host</dt><dd class="host">${escapeHtml(new URL(clientId).host)}</dd>
<dd class="note">This server read the client's description from ${escapeHtml(clientId)}.</dd>`
    : `<dt>Client</dt><dd>Registered itself with this server. Anyone can register a client, so its name proves nothing.</dd>`;
  const where =
    redirect.kind === "loopback"
      ? `<p class="warning"><strong>This sends your authorization to a program running on this computer.</strong> Approve only if you started signing in from an app on this computer just now, such as the github-rag-mcp bridge. Any program on this computer could be listening at that address.</p>`
      : redirect.kind === "app"
        ? `<p class="warning">This sends your authorization to whichever application on this device handles <strong>${escapeHtml(new URL(redirectUri).protocol)}</strong> links. Approve only if you started signing in from that application just now.</p>`
        : `<p class="warning">This sends your authorization to <strong>${escapeHtml(redirect.host)}</strong>, which can then use github-rag-mcp as you. Approve only if you trust that site and started signing in there just now.</p>`;
  return page(
    "Authorize github-rag-mcp access",
    `<h1>Authorize access to github-rag-mcp</h1>
<p><strong>${name}</strong> <span class="note">(name supplied by the client, not verified)</span> is asking to use github-rag-mcp with your GitHub account.</p>
<dl>
${client}
<dt>You will be sent to</dt><dd class="host">${escapeHtml(redirect.host)}</dd>
<dd class="note">${escapeHtml(redirectUri)}</dd>
</dl>
${where}
<p class="note">If you did not start this, cancel. GitHub may not ask you again after you approve.</p>
<form method="post" action="${CONSENT_PATH}">
<input type="hidden" name="request" value="${escapeHtml(token)}">
<button type="submit" name="decision" value="approve">Approve</button>
<button type="submit" name="decision" value="deny">Cancel</button>
</form>`,
  );
}

/** One answer for an expired, tampered, foreign-browser or missing token. */
export function invalidRequestPage(): Response {
  return new Response(
    page(
      "Sign-in could not continue",
      `<h1>Sign-in could not continue</h1>
<p>This authorization request has expired, or it was started in another browser. Start signing in again from your app.</p>`,
    ),
    { status: 400, headers: { ...PAGE_SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" } },
  );
}
