/**
 * OAuth wiring against the real @cloudflare/workers-oauth-provider inside workerd,
 * with the production compatibility flags (issues #299, #302). Only the network is
 * faked: GitHub, third-party document hosts, and the path back to this Worker's own
 * front door, which `global_fetch_strictly_public` provides in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import worker from "./index.js";
import { CLIENT_METADATA_PATH } from "./client-metadata.js";
import { BROWSER_COOKIE, CONSENT_PATH } from "./consent.js";

const ORIGIN = "https://rag.example.com";
const BRIDGE_CLIENT_ID = `${ORIGIN}${CLIENT_METADATA_PATH}`;
const THIRD_PARTY_ID = "https://client.example.com/oauth/metadata.json";
const VERIFIER = "synthetic-verifier-synthetic-verifier-synthetic-verifier";

let documentResponses: Map<string, () => Response>;
let outbound: string[];
let nextGitHubUser: number;
/** GitHub's answer to the organization membership check (issue #320). */
let membershipAnswer: () => Response;
let callerIp: string;
let browserCookie: string | null;

/** The one browser of a test: carries the cookie the Worker last set, as a browser would. */
async function callWorker(input: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  const request = new Request(input, init);
  request.headers.set("CF-Connecting-IP", callerIp);
  if (browserCookie) request.headers.set("Cookie", `${BROWSER_COOKIE}=${browserCookie}`);
  const response = await worker.fetch(request, env as never, ctx);
  await waitOnExecutionContext(ctx);
  const set = response.headers.get("Set-Cookie")?.match(new RegExp(`^${BROWSER_COOKIE}=([^;]+)`));
  if (set) browserCookie = set[1];
  return response;
}

beforeEach(() => {
  documentResponses = new Map();
  outbound = [];
  browserCookie = null;
  nextGitHubUser = Math.floor(Math.random() * 1e9) + 1;
  membershipAnswer = () => Response.json({ state: "active", user: { id: nextGitHubUser } });
  // The limiter lives as long as the isolate: each test gets its own count.
  callerIp = `2001:db8::${crypto.randomUUID().slice(0, 4)}:${crypto.randomUUID().slice(0, 4)}`;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    outbound.push(url);
    if (url.startsWith(`${ORIGIN}/`)) return callWorker(url);
    if (url === "https://github.com/login/oauth/access_token") {
      return Response.json({ access_token: "ghu_synthetic", refresh_token: "ghr_synthetic" });
    }
    if (url === "https://api.github.com/user") {
      return Response.json({ id: nextGitHubUser, login: "synthetic-user" });
    }
    if (url === "https://api.github.com/orgs/Liplus-Project/memberships/synthetic-user") {
      return membershipAnswer();
    }
    const document = documentResponses.get(url);
    return document ? document() : new Response("not found", { status: 404 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function codeChallenge(): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(VERIFIER));
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function authorize(clientId: string, redirectUri: string): Promise<Response> {
  const url = new URL(`${ORIGIN}/oauth/authorize`);
  for (const [key, value] of Object.entries({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state: "synthetic-state",
    code_challenge: await codeChallenge(),
    code_challenge_method: "S256",
  })) url.searchParams.set(key, value);
  return callWorker(url.toString());
}

/** Follows authorize's redirect to the consent page, and reads the token its form posts. */
async function openConsent(start: Response): Promise<{ page: Response; html: string; token: string }> {
  expect(start.status).toBe(302);
  const location = new URL(start.headers.get("Location")!);
  expect(location.origin + location.pathname).toBe(`${ORIGIN}${CONSENT_PATH}`);
  const page = await callWorker(location.toString());
  const html = await page.text();
  return { page, html, token: html.match(/name="request" value="([^"]+)"/)?.[1] ?? "" };
}

function decide(token: string, decision: string): Promise<Response> {
  return callWorker(`${ORIGIN}${CONSENT_PATH}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ request: token, decision }),
  });
}

/** authorize -> consent page -> Approve: the GitHub authorize URL the browser is sent to. */
async function approveToGitHub(clientId: string, redirectUri: string): Promise<URL> {
  const { page, token } = await openConsent(await authorize(clientId, redirectUri));
  expect(page.status).toBe(200);
  const approved = await decide(token, "approve");
  expect(approved.status).toBe(302);
  const github = new URL(approved.headers.get("Location")!);
  expect(github.origin).toBe("https://github.com");
  return github;
}

function callback(state: string): Promise<Response> {
  const url = new URL(`${ORIGIN}/oauth/callback`);
  url.searchParams.set("code", "synthetic-github-code");
  url.searchParams.set("state", state);
  return callWorker(url.toString());
}

/** Browser path: authorize -> consent -> GitHub -> callback -> the client's redirect URI. */
async function completeAuthorization(clientId: string, redirectUri: string): Promise<string> {
  const github = await approveToGitHub(clientId, redirectUri);
  const finished = await callback(github.searchParams.get("state")!);
  expect(finished.status).toBe(302);
  const landed = new URL(finished.headers.get("Location")!);
  expect(landed.origin + landed.pathname).toBe(new URL(redirectUri).origin + "/callback");
  return landed.searchParams.get("code")!;
}

async function tokenRequest(fields: Record<string, string>): Promise<Response> {
  return callWorker(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields),
  });
}

async function exchange(clientId: string, redirectUri: string, code: string) {
  const response = await tokenRequest({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: VERIFIER,
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { access_token: string; refresh_token: string };
}

async function refresh(clientId: string, refreshToken: string): Promise<Response> {
  return tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId });
}

async function registerClient(redirectUris: string[]): Promise<string> {
  const response = await callWorker(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "github-rag-mcp-cli",
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** The unsigned `state` this Worker issued before issue #302, naming a chosen client. */
function legacyState(clientId: unknown, redirectUri = "https://client.example.com/callback"): string {
  return btoa(JSON.stringify({
    oauthRequest: {
      responseType: "code",
      clientId,
      redirectUri,
      scope: [],
      state: "synthetic-state",
      codeChallenge: "synthetic-challenge",
      codeChallengeMethod: "S256",
    },
  }));
}

function base64urlJson(value: unknown): string {
  return btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeTokenPayload(token: string): Record<string, any> {
  return JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
}

function serveDocument(url: string, fields: Record<string, unknown>, init?: ResponseInit): void {
  documentResponses.set(url, () => Response.json({ client_id: url, ...fields }, init));
}

const THIRD_PARTY_FIELDS = {
  client_name: "Third Party",
  redirect_uris: ["https://client.example.com/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};

describe("server metadata", () => {
  it("advertises CIMD alongside the unchanged DCR endpoint", async () => {
    const response = await callWorker(`${ORIGIN}/.well-known/oauth-authorization-server`);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(metadata.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
  });
});

describe("the bridge's own document", () => {
  it("is served publicly, is cacheable, and names itself", async () => {
    const response = await callWorker(BRIDGE_CLIENT_ID);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await response.json()).toMatchObject({
      client_id: BRIDGE_CLIENT_ID,
      redirect_uris: ["http://127.0.0.1/callback"],
      token_endpoint_auth_method: "none",
    });
  });

  it("completes authorize, callback, token exchange and refresh on an ephemeral port", async () => {
    const redirectUri = "http://127.0.0.1:53412/callback";
    const code = await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri);
    const tokens = await exchange(BRIDGE_CLIENT_ID, redirectUri, code);
    expect(outbound).toContain(BRIDGE_CLIENT_ID);

    const refreshed = await refresh(BRIDGE_CLIENT_ID, tokens.refresh_token);
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as { access_token: string }).access_token).toBeTruthy();
  });

  it("accepts another ephemeral port but no host the document does not declare", async () => {
    expect((await authorize(BRIDGE_CLIENT_ID, "http://127.0.0.1:61000/callback")).status).toBe(302);
    expect((await authorize(BRIDGE_CLIENT_ID, "http://localhost:61000/callback")).status).toBe(400);
    expect((await authorize(BRIDGE_CLIENT_ID, "http://127.0.0.1:61000/other")).status).toBe(400);
    expect((await authorize(BRIDGE_CLIENT_ID, "https://evil.example.com/callback")).status).toBe(400);
  });

  it("keeps a login on one machine from signing out another", async () => {
    const redirectUri = "http://127.0.0.1:53412/callback";
    const first = await exchange(BRIDGE_CLIENT_ID, redirectUri, await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri));
    await exchange(BRIDGE_CLIENT_ID, redirectUri, await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri));
    expect((await refresh(BRIDGE_CLIENT_ID, first.refresh_token)).status).toBe(200);
  });
});

describe("a third-party document", () => {
  it("completes the flow when the document is valid", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    const redirectUri = "https://client.example.com/callback";
    const tokens = await exchange(THIRD_PARTY_ID, redirectUri, await completeAuthorization(THIRD_PARTY_ID, redirectUri));
    expect((await refresh(THIRD_PARTY_ID, tokens.refresh_token)).status).toBe(200);
  });

  it("requires an exact match on a non-loopback redirect URI", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    expect((await authorize(THIRD_PARTY_ID, "https://client.example.com/callback/extra")).status).toBe(400);
  });

  it.each<[string, () => Response]>([
    ["a client_id that does not match the URL", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: "https://other.example.com/m.json" })],
    ["no client_name", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, client_name: undefined })],
    ["no redirect_uris", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, redirect_uris: [] })],
    ["private_key_jwt", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, token_endpoint_auth_method: "private_key_jwt" })],
    ["client_secret_post", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, token_endpoint_auth_method: "client_secret_post" })],
    ["no authorization_code grant", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, grant_types: ["refresh_token"] })],
    ["a body over 5 KiB", () => Response.json({ ...THIRD_PARTY_FIELDS, client_id: THIRD_PARTY_ID, padding: "x".repeat(6000) })],
    ["a non-JSON body", () => new Response("<html></html>")],
    ["a 404", () => new Response("not found", { status: 404 })],
    ["a 500", () => new Response("error", { status: 500 })],
  ])("refuses %s with one uniform answer and no GitHub redirect", async (_name, document) => {
    documentResponses.set(THIRD_PARTY_ID, document);
    const response = await authorize(THIRD_PARTY_ID, "https://client.example.com/callback");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_client",
      error_description: "Client ID Metadata Document could not be resolved or is invalid",
    });
  });

  it("gives up on a document whose body never finishes, on both endpoints", async () => {
    // The library's own timer stops at the response headers.
    documentResponses.set(THIRD_PARTY_ID, () => new Response(new ReadableStream({ start() {} }), { status: 200 }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const authorization = authorize(THIRD_PARTY_ID, "https://client.example.com/callback");
      const token = refresh(THIRD_PARTY_ID, "a:b:c");
      await vi.advanceTimersByTimeAsync(15_000);
      expect((await authorization).status).toBe(400);
      expect((await token).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fetches no URL the document names", async () => {
    serveDocument(THIRD_PARTY_ID, {
      ...THIRD_PARTY_FIELDS,
      logo_uri: "https://logo.example.com/logo.png",
      jwks_uri: "https://jwks.example.com/keys",
    });
    await authorize(THIRD_PARTY_ID, "https://client.example.com/callback");
    expect(outbound.every((url) => url === THIRD_PARTY_ID)).toBe(true);
  });

  it.each([
    "https://user@client.example.com/metadata.json",
    "https://client.example.com/a/../metadata.json",
    "https://client.example.com/metadata.json#fragment",
    "https://client.example.com:8443/metadata.json",
    "https://192.0.2.1/metadata.json",
    "https://localhost/metadata.json",
  ])("never fetches %s", async (clientId) => {
    const authorization = await authorize(clientId, "https://client.example.com/callback");
    expect(authorization.status).toBe(400);
    const token = await refresh(clientId, "a:b:c");
    expect(token.status).toBe(401);
    expect(outbound).toEqual([]);
  });

  it("gives a token request the same refusal when the document cannot be resolved", async () => {
    const response = await refresh(THIRD_PARTY_ID, "a:b:c");
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toBe("invalid_client");
  });
});

describe("the callback's state", () => {
  const loopback = "http://127.0.0.1:53412/callback";

  it.each([
    ["an IP-literal document URL", "https://192.0.2.1/metadata.json"],
    ["a special-use document URL", "https://localhost/metadata.json"],
    ["an array", ["https://192.0.2.1/metadata.json"]],
    ["a missing value", undefined],
    ["a reachable document", THIRD_PARTY_ID],
  ])("refuses the unsigned form naming %s, before any fetch or spending the GitHub code", async (_name, clientId) => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    const response = await callback(legacyState(clientId));
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid state parameter");
    expect(outbound).toEqual([]);
  });

  it("refuses a signed state whose request was altered", async () => {
    const state = (await approveToGitHub(BRIDGE_CLIENT_ID, loopback)).searchParams.get("state")!;
    const payload = decodeTokenPayload(state);
    payload.r.redirectUri = "http://127.0.0.1:9/callback";
    const [version, , mac] = state.split(".");
    outbound.length = 0;
    expect((await callback(`${version}.${base64urlJson(payload)}.${mac}`)).status).toBe(400);
    expect(outbound).toEqual([]);
  });

  it("refuses a state signed for another browser", async () => {
    const state = (await approveToGitHub(BRIDGE_CLIENT_ID, loopback)).searchParams.get("state")!;
    outbound.length = 0;
    browserCookie = null;
    expect((await callback(state)).status).toBe(400);
    await authorize(BRIDGE_CLIENT_ID, loopback); // the other browser now has a cookie of its own
    outbound.length = 0;
    expect((await callback(state)).status).toBe(400);
    expect(outbound).toEqual([]);
  });

  it("refuses the consent page's token in place of the GitHub state", async () => {
    const { token } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    outbound.length = 0;
    expect((await callback(token)).status).toBe(400);
    expect(outbound).toEqual([]);
  });

  it("refuses a state and a consent token past their ten minutes", async () => {
    const { token } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    const state = (await approveToGitHub(BRIDGE_CLIENT_ID, loopback)).searchParams.get("state")!;
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 601_000);
    outbound.length = 0;
    expect((await decide(token, "approve")).status).toBe(400);
    expect((await callback(state)).status).toBe(400);
    expect(outbound).toEqual([]);
  });

  it("answers uniformly when the document can no longer be resolved at the callback", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    const state = (await approveToGitHub(THIRD_PARTY_ID, "https://client.example.com/callback")).searchParams.get("state")!;
    documentResponses.clear();
    const response = await callback(state);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_client",
      error_description: "Client ID Metadata Document could not be resolved or is invalid",
    });
  });
});

describe("the consent step", () => {
  const loopback = "http://127.0.0.1:53412/callback";

  it("sends authorize to the consent page with a host-only browser cookie, not to GitHub", async () => {
    const start = await authorize(BRIDGE_CLIENT_ID, loopback);
    expect(start.status).toBe(302);
    expect(new URL(start.headers.get("Location")!).pathname).toBe(CONSENT_PATH);
    const cookie = start.headers.get("Set-Cookie")!;
    expect(cookie.startsWith(`${BROWSER_COOKIE}=`)).toBe(true);
    for (const attribute of ["Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) expect(cookie).toContain(attribute);
    expect(cookie).not.toContain("Domain");
    expect(outbound.some((url) => url.includes("github.com"))).toBe(false);
  });

  it("stops an attacker's registered redirect at a page naming the attacker's host", async () => {
    const attacker = "https://attacker.example/cb";
    const clientId = await registerClient([attacker]);
    const { page, html } = await openConsent(await authorize(clientId, attacker));
    expect(page.status).toBe(200);
    expect(html).toContain(`<dd class="host">attacker.example</dd>`);
    expect(html).toContain("Approve only if you trust that site");
    expect(html).toContain("Anyone can register a client, so its name proves nothing.");
    expect(outbound.some((url) => url.includes("github.com"))).toBe(false);
  });

  it("names the client_id host of a document client, and warns on a loopback redirect", async () => {
    const { page, html } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    expect(html).toContain(`<dt>Client ID host</dt><dd class="host">rag.example.com</dd>`);
    expect(html).toContain(`<dd class="host">127.0.0.1:53412</dd>`);
    expect(html).toContain("This sends your authorization to a program running on this computer.");
    expect(html).toContain("github-rag-mcp-cli");
    const csp = page.headers.get("Content-Security-Policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(page.headers.get("X-Frame-Options")).toBe("DENY");
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
  });

  it("escapes a client name chosen to inject markup", async () => {
    const response = await callWorker(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: `<script>alert(1)</script>"><img src=x>`,
        redirect_uris: [loopback],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id } = (await response.json()) as { client_id: string };
    const { html } = await openConsent(await authorize(client_id, loopback));
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;&#34;&#62;&#60;img src=x&#62;");
  });

  it("refuses the page and the decision in a browser without the cookie", async () => {
    const start = await authorize(BRIDGE_CLIENT_ID, loopback);
    const location = start.headers.get("Location")!;
    const { token } = await openConsent(start);
    browserCookie = null;
    expect((await callWorker(location)).status).toBe(400);
    // A cross-site form post carries no SameSite=Lax cookie, so this is its answer too.
    const posted = await decide(token, "approve");
    expect(posted.status).toBe(400);
    expect(posted.headers.get("Location")).toBeNull();
  });

  it("refuses an altered consent token", async () => {
    const { token } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    const payload = decodeTokenPayload(token);
    payload.r.redirectUri = "http://127.0.0.1:9/callback";
    const [version, , mac] = token.split(".");
    const altered = `${version}.${base64urlJson(payload)}.${mac}`;
    expect((await callWorker(`${ORIGIN}${CONSENT_PATH}?request=${altered}`)).status).toBe(400);
    expect((await decide(altered, "approve")).status).toBe(400);
  });

  it("sends a cancel back to the client as access_denied, with no code", async () => {
    const { token } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    const denied = await decide(token, "deny");
    expect(denied.status).toBe(302);
    const landed = new URL(denied.headers.get("Location")!);
    expect(landed.origin + landed.pathname).toBe("http://127.0.0.1:53412/callback");
    expect(landed.searchParams.get("error")).toBe("access_denied");
    expect(landed.searchParams.get("state")).toBe("synthetic-state");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it("lets two flows in one browser both complete", async () => {
    const first = (await approveToGitHub(BRIDGE_CLIENT_ID, "http://127.0.0.1:50001/callback")).searchParams.get("state")!;
    const second = (await approveToGitHub(BRIDGE_CLIENT_ID, "http://127.0.0.1:50002/callback")).searchParams.get("state")!;
    expect(new URL((await callback(first)).headers.get("Location")!).port).toBe("50001");
    expect(new URL((await callback(second)).headers.get("Location")!).port).toBe("50002");
  });

  it("answers a registered client's unknown or missing redirect URI with 400", async () => {
    const clientId = await registerClient([loopback]);
    expect((await authorize(clientId, "https://elsewhere.example/callback")).status).toBe(400);
    expect((await authorize(clientId, "")).status).toBe(400);
    expect((await authorize("", loopback)).status).toBe(400);
  });

  it("serves its pages unframeable, uncached, scriptless and without a referrer", async () => {
    const { page } = await openConsent(await authorize(BRIDGE_CLIENT_ID, loopback));
    expect(page.status).toBe(200);
    const refused = await callWorker(`${ORIGIN}${CONSENT_PATH}?request=not-a-token`);
    expect(refused.status).toBe(400);
    for (const response of [page, refused]) {
      expect(response.headers.get("Content-Security-Policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      );
      expect(response.headers.get("X-Frame-Options")).toBe("DENY");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("keeps the redirects of authorize and of both decisions uncached and without a referrer", async () => {
    const start = await authorize(BRIDGE_CLIENT_ID, loopback);
    const { token } = await openConsent(start);
    const approved = await decide(token, "approve");
    const denied = await decide(token, "deny");
    expect(new URL(approved.headers.get("Location")!).host).toBe("github.com");
    expect(new URL(denied.headers.get("Location")!).host).toBe("127.0.0.1:53412");
    for (const response of [start, approved, denied]) {
      expect(response.status).toBe(302);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
    }
  });

  it("allows only GET and POST", async () => {
    expect((await callWorker(`${ORIGIN}${CONSENT_PATH}`, { method: "PUT" })).status).toBe(405);
  });
});

describe("the limit on fetches a caller can cause", () => {
  const redirectUri = "https://client.example.com/callback";

  it("refuses the 11th authorize with 429 and Retry-After, without fetching", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    for (let i = 0; i < 10; i++) expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(302);
    outbound.length = 0;
    const limited = await authorize(THIRD_PARTY_ID, redirectUri);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("60");
    expect(outbound).toEqual([]);
  });

  it("shares one count across authorize, callback and token", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    // Only authorize counts on the way to a signed state; the consent page fetches nothing.
    const states: string[] = [];
    for (let i = 0; i < 4; i++) states.push((await approveToGitHub(THIRD_PARTY_ID, redirectUri)).searchParams.get("state")!);
    for (let i = 0; i < 3; i++) expect((await callback(states[i])).status).toBe(302);
    for (let i = 0; i < 3; i++) await refresh(THIRD_PARTY_ID, "a:b:c");
    outbound.length = 0;
    expect((await refresh(THIRD_PARTY_ID, "a:b:c")).status).toBe(429);
    expect((await callback(states[3])).status).toBe(429);
    expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(429);
    expect(outbound).toEqual([]);
  });

  it("leaves another caller alone", async () => {
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    for (let i = 0; i < 11; i++) await authorize(THIRD_PARTY_ID, redirectUri);
    callerIp = "2001:db8::beef";
    expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(302);
  });

  it("does not count the Worker's own document", async () => {
    for (let i = 0; i < 12; i++) {
      expect((await authorize(BRIDGE_CLIENT_ID, "http://127.0.0.1:53412/callback")).status).toBe(302);
    }
    expect((await refresh(BRIDGE_CLIENT_ID, "a:b:c")).status).toBe(400);
  });

  it("does not count a registered client_id", async () => {
    const clientId = await registerClient(["http://127.0.0.1:53412/callback"]);
    for (let i = 0; i < 12; i++) {
      expect((await authorize(clientId, "http://127.0.0.1:53412/callback")).status).toBe(302);
      expect((await refresh(clientId, "a:b:c")).status).toBe(400);
    }
  });

  it("does not count a URL refused for its shape", async () => {
    for (let i = 0; i < 12; i++) {
      expect((await authorize("https://192.0.2.1/metadata.json", redirectUri)).status).toBe(400);
    }
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(302);
  });

  it("remembers no failure: a corrected document works on the next try", async () => {
    expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(400);
    serveDocument(THIRD_PARTY_ID, THIRD_PARTY_FIELDS);
    expect((await authorize(THIRD_PARTY_ID, redirectUri)).status).toBe(302);
  });
});

describe("registered clients (DCR) are unchanged", () => {
  const redirectUri = "http://127.0.0.1:53412/callback";

  it("issues and refreshes through KV alone, without any document fetch", async () => {
    const clientId = await registerClient([redirectUri, "http://localhost:53412/callback"]);
    const tokens = await exchange(clientId, redirectUri, await completeAuthorization(clientId, redirectUri));
    const refreshed = await refresh(clientId, tokens.refresh_token);
    expect(refreshed.status).toBe(200);
    expect(outbound.filter((url) => url.includes("metadata"))).toEqual([]);
  });

  it("still revokes this user's earlier grant for the same client on re-authorization", async () => {
    const clientId = await registerClient([redirectUri]);
    const first = await exchange(clientId, redirectUri, await completeAuthorization(clientId, redirectUri));
    await exchange(clientId, redirectUri, await completeAuthorization(clientId, redirectUri));
    expect((await refresh(clientId, first.refresh_token)).status).toBe(400);
  });

  it("keeps refreshing a grant issued before the document path existed", async () => {
    const clientId = await registerClient([redirectUri]);
    const tokens = await exchange(clientId, redirectUri, await completeAuthorization(clientId, redirectUri));
    // A bridge that has moved on to the document still holds this refresh token.
    await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri);
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(200);
  });

  it("keeps the library's answer for an unknown registered client_id", async () => {
    const response = await refresh("no-such-client", "a:b:c");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_client", error_description: "Client not found" });
  });
});

describe("organization membership (issue #320)", () => {
  const redirectUri = "http://127.0.0.1:53412/callback";
  const MEMBERSHIP_URL = "https://api.github.com/orgs/Liplus-Project/memberships/synthetic-user";

  async function callbackAfterApproval(): Promise<Response> {
    const github = await approveToGitHub(BRIDGE_CLIENT_ID, redirectUri);
    return callback(github.searchParams.get("state")!);
  }

  it("asks the default organization with the Worker's read token at sign-in", async () => {
    const calls: string[] = [];
    const answer = membershipAnswer;
    membershipAnswer = () => {
      calls.push(MEMBERSHIP_URL);
      return answer();
    };
    const tokens = await exchange(BRIDGE_CLIENT_ID, redirectUri, await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri));
    expect(tokens.access_token).toBeTruthy();
    expect(calls).toEqual([MEMBERSHIP_URL]);
  });

  it("refuses a non-member's sign-in with access_denied and no code", async () => {
    membershipAnswer = () => new Response("Not Found", { status: 404 });
    const response = await callbackAfterApproval();
    expect(response.status).toBe(302);
    const landed = new URL(response.headers.get("Location")!);
    expect(landed.origin + landed.pathname).toBe("http://127.0.0.1:53412/callback");
    expect(landed.searchParams.get("error")).toBe("access_denied");
    expect(landed.searchParams.get("state")).toBe("synthetic-state");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it("refuses a pending invitation as it refuses a non-member", async () => {
    membershipAnswer = () => Response.json({ state: "pending", user: { id: nextGitHubUser } });
    const landed = new URL((await callbackAfterApproval()).headers.get("Location")!);
    expect(landed.searchParams.get("error")).toBe("access_denied");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it("refuses sign-in when membership cannot be confirmed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    membershipAnswer = () => new Response("Resource not accessible by integration", { status: 403 });
    const landed = new URL((await callbackAfterApproval()).headers.get("Location")!);
    expect(landed.searchParams.get("error")).toBe("temporarily_unavailable");
    expect(landed.searchParams.has("code")).toBe(false);
  });

  it("stores nothing for a refused sign-in, the GitHub token included", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const kv = (env as unknown as { OAUTH_KV: KVNamespace }).OAUTH_KV;
    // The whole store, not a search for the token: a grant's props are encrypted.
    const stored = async () => {
      const { keys, list_complete } = await kv.list();
      expect(list_complete).toBe(true);
      return Promise.all(keys.map(async ({ name }) => [name, await kv.get(name)]));
    };
    const answers: Array<[string, () => Response]> = [
      ["access_denied", () => new Response("Not Found", { status: 404 })],
      ["access_denied", () => Response.json({ state: "pending", user: { id: nextGitHubUser } })],
      ["temporarily_unavailable", () => new Response("upstream", { status: 502 })],
    ];
    const member = membershipAnswer;
    for (const [error, answer] of answers) {
      membershipAnswer = answer;
      const before = await stored();
      const response = await callbackAfterApproval();
      expect(new URL(response.headers.get("Location")!).searchParams.get("error")).toBe(error);
      expect(outbound).toContain("https://github.com/login/oauth/access_token");
      expect(await stored()).toEqual(before);
      expect(JSON.stringify([...response.headers])).not.toMatch(/gh[ur]_/);
    }

    // The same comparison does see an accepted sign-in.
    membershipAnswer = member;
    const before = await stored();
    await callbackAfterApproval();
    expect((await stored()).length).toBeGreaterThan(before.length);
  });

  it("stops an already issued grant at its next refresh, and leaves the grant untouched", async () => {
    const tokens = await exchange(BRIDGE_CLIENT_ID, redirectUri, await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri));
    membershipAnswer = () => new Response("Not Found", { status: 404 });
    const refused = await refresh(BRIDGE_CLIENT_ID, tokens.refresh_token);
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_grant");

    // The refusal rotated nothing: membership restored, the same refresh token works.
    membershipAnswer = () => Response.json({ state: "active", user: { id: nextGitHubUser } });
    expect((await refresh(BRIDGE_CLIENT_ID, tokens.refresh_token)).status).toBe(200);
  });

  it("refuses a refresh when membership cannot be confirmed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tokens = await exchange(BRIDGE_CLIENT_ID, redirectUri, await completeAuthorization(BRIDGE_CLIENT_ID, redirectUri));
    membershipAnswer = () => new Response("upstream", { status: 502 });
    const refused = await refresh(BRIDGE_CLIENT_ID, tokens.refresh_token);
    expect(refused.status).toBe(503);
    expect(((await refused.json()) as { error: string }).error).toBe("server_error");
  });

  it("applies the same check to a registered client's refresh", async () => {
    const clientId = await registerClient([redirectUri]);
    const tokens = await exchange(clientId, redirectUri, await completeAuthorization(clientId, redirectUri));
    membershipAnswer = () => new Response("Not Found", { status: 404 });
    expect((await refresh(clientId, tokens.refresh_token)).status).toBe(400);
  });
});
