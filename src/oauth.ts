/**
 * OAuth Provider configuration for GitHub App OAuth 2.1
 *
 * Integrates @cloudflare/workers-oauth-provider to handle:
 * - RFC 8414 metadata discovery (/.well-known/oauth-authorization-server)
 * - RFC 7591 dynamic client registration (/oauth/register)
 * - Client ID Metadata Documents (URL-form client_id, see ./client-metadata.ts)
 * - Authorization code flow with PKCE (S256), behind a consent page (./consent.ts)
 * - Token issuance and refresh (/oauth/token)
 * - GitHub App OAuth as upstream identity provider
 * - Sign-in limited to members of one organization, at login and at refresh
 *   (issue #320, ./org-membership.ts)
 *
 * Pattern ported from github-webhook-mcp/worker/src/oauth.ts
 */
import {
  GrantType,
  OAuthProvider,
  type AuthRequest,
  type ClientInfo,
  type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import {
  clientMetadataError,
  clientMetadataGate,
  isClientMetadataUrl,
  isUsableMetadataClient,
  tokenRequestClientId,
  withClientMetadataDeadline,
} from "./client-metadata.js";
import {
  CONSENT_PATH,
  PAGE_SECURITY_HEADERS,
  TOKEN_TTL_S,
  bindingOf,
  browserCookieHeader,
  browserCookieValue,
  invalidRequestPage,
  readBrowserCookie,
  renderConsentPage,
  signToken,
  verifyToken,
} from "./consent.js";
import {
  NOT_MEMBER_DESCRIPTION,
  OrgAccessRefused,
  UNCONFIRMED_DESCRIPTION,
  checkOrgMembership,
  type OrgMembership,
  type OrgMembershipEnv,
} from "./org-membership.js";

/** GitHub OAuth endpoints */
const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_API = "https://api.github.com/user";

const USER_AGENT = "github-rag-mcp";

/**
 * Props stored with each OAuth grant (encrypted in KV).
 * Contains the GitHub identity and upstream tokens for the authenticated user.
 */
export interface GitHubUserProps {
  /** GitHub user ID (numeric, stable identifier) */
  githubUserId: number;
  /** GitHub login (username) */
  githubLogin: string;
  /** GitHub access token (ghu_ prefix, 8h TTL) */
  githubAccessToken: string;
  /** GitHub refresh token (ghr_ prefix, 6mo TTL) */
  githubRefreshToken: string;
}

/**
 * Extended environment with OAuth-specific bindings.
 * OAUTH_KV is the KV namespace used by the provider for token/client/grant storage.
 */
export interface OAuthEnv extends OrgMembershipEnv {
  OAUTH_KV: KVNamespace;
  GITHUB_CLIENT_ID: string;
  GITHUB_CLIENT_SECRET: string;
}

/**
 * Props consumed by the MCP tool handlers on the /mcp route, after the inner
 * handler rewrites ctx.props from GitHubUserProps. Distinct from
 * GitHubUserProps so the MCP surface does not see the user's GitHub tokens: it
 * reads GitHub with the Worker's own token (`./github-app-auth.ts`).
 */
export interface McpProps {
  githubUserId: number;
  githubLogin: string;
}

/**
 * Read GitHubUserProps from ctx. OAuthProvider sets ctx.props after access
 * token validation on protected routes, but the workers-types ExecutionContext
 * declaration does not include `props`. Centralize the cast here so call
 * sites stay type-safe.
 */
export function readGitHubProps(ctx: ExecutionContext): GitHubUserProps | undefined {
  return (ctx as unknown as { props?: GitHubUserProps }).props;
}

/**
 * Replace ctx.props with the McpProps shape the MCP handler republishes.
 * Mirrors readGitHubProps on the write side.
 */
export function writeMcpProps(ctx: ExecutionContext, props: McpProps): void {
  (ctx as unknown as { props: McpProps }).props = props;
}

/**
 * Read OAUTH_PROVIDER helper that OAuthProvider injects into env on default
 * routes. The library injects OAuthHelpers under a known key but its env
 * generic does not declare it, so call sites would otherwise need an ad-hoc
 * cast each time.
 */
export function readOAuthHelpers(env: OAuthEnv): OAuthHelpers {
  return (env as unknown as OAuthEnv & { OAUTH_PROVIDER: OAuthHelpers }).OAUTH_PROVIDER;
}

/**
 * Handle the /oauth/authorize endpoint.
 *
 * Validates the MCP client's request, then sends the browser to this Worker's
 * consent page (issue #302) rather than to GitHub. The request travels in a token
 * signed for this browser's cookie, so nothing is stored. The answer to a valid
 * request stays a 302, which is what the bridge's probe reads as acceptance.
 */
export async function handleAuthorize(
  request: Request,
  env: OAuthEnv,
  oauthHelpers: OAuthHelpers,
): Promise<Response> {
  const clientId = new URL(request.url).searchParams.get("client_id") ?? "";
  // A URL-form client_id is answered here: the library throws on a bad document,
  // and that must not surface as an uncaught exception.
  let authRequest: AuthRequest;
  let client: ClientInfo | null;
  const refused = clientMetadataGate(request, clientId, 400);
  if (refused) return refused;
  if (isClientMetadataUrl(clientId)) {
    try {
      [authRequest, client] = await withClientMetadataDeadline(
        (async () => {
          const parsed = await oauthHelpers.parseAuthRequest(request);
          const found = await oauthHelpers.lookupClient(clientId);
          if (!isUsableMetadataClient(found)) throw new Error("Document lacks a required field");
          return [parsed, found] as const;
        })(),
      );
    } catch (error) {
      console.warn("CIMD authorization refused:", error instanceof Error ? error.message : error);
      return clientMetadataError(400);
    }
  } else {
    try {
      authRequest = await oauthHelpers.parseAuthRequest(request);
      client = clientId ? await oauthHelpers.lookupClient(clientId) : null;
    } catch {
      return invalidAuthorizationRequest();
    }
  }
  // The library checks the redirect URI only when one is given; the consent page
  // has to name its host, and completion would refuse it later anyway.
  if (!client || !authRequest.redirectUri) return invalidAuthorizationRequest();

  const cookie = browserCookieValue(request);
  const token = await signToken(env.GITHUB_CLIENT_SECRET, {
    k: "consent",
    b: await bindingOf(cookie),
    e: Math.floor(Date.now() / 1000) + TOKEN_TTL_S,
    r: authRequest,
    ...(client.clientName ? { n: client.clientName } : {}),
  });
  const consentUrl = new URL(CONSENT_PATH, request.url);
  consentUrl.searchParams.set("request", token);
  return redirectWithCookie(consentUrl.toString(), cookie);
}

/**
 * Handle /oauth/consent: GET shows the client and the redirect URI host, POST
 * carries the user's decision. Only an approval reaches GitHub.
 */
export async function handleConsent(request: Request, env: OAuthEnv): Promise<Response> {
  const cookie = readBrowserCookie(request);
  if (request.method === "GET") {
    const token = new URL(request.url).searchParams.get("request");
    const payload = await verifyToken(env.GITHUB_CLIENT_SECRET, token, "consent", cookie);
    if (!payload || !token) return invalidRequestPage();
    return new Response(renderConsentPage(payload, token), {
      headers: { ...PAGE_SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" },
    });
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, POST" } });
  }

  // A cross-site POST carries no SameSite=Lax cookie, so it fails the binding here.
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return invalidRequestPage();
  }
  const token = form.get("request");
  const payload = await verifyToken(
    env.GITHUB_CLIENT_SECRET,
    typeof token === "string" ? token : null,
    "consent",
    cookie,
  );
  if (!payload || !cookie) return invalidRequestPage();

  if (form.get("decision") !== "approve") {
    // RFC 6749 section 4.1.2.1: the client learns of the refusal, and no code is issued.
    const denied = new URL(payload.r.redirectUri);
    denied.searchParams.set("error", "access_denied");
    if (payload.r.state) denied.searchParams.set("state", payload.r.state);
    return redirectWithCookie(denied.toString(), cookie);
  }

  const state = await signToken(env.GITHUB_CLIENT_SECRET, {
    k: "github",
    b: payload.b,
    e: Math.floor(Date.now() / 1000) + TOKEN_TTL_S,
    r: payload.r,
  });
  const githubAuthUrl = new URL(GITHUB_AUTHORIZE_URL);
  githubAuthUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  // Redirect back to our /oauth/callback after GitHub auth
  githubAuthUrl.searchParams.set("redirect_uri", new URL("/oauth/callback", request.url).toString());
  githubAuthUrl.searchParams.set("state", state);
  // GitHub App OAuth: scope is empty (fine-grained permissions via App settings)
  return redirectWithCookie(githubAuthUrl.toString(), cookie);
}

/** Every step re-sets the browser cookie, so its lifetime runs from the latest step. */
function redirectWithCookie(location: string, cookie: string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Set-Cookie": browserCookieHeader(cookie),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function invalidAuthorizationRequest(): Response {
  return Response.json(
    { error: "invalid_request", error_description: "Unknown client or redirect URI" },
    { status: 400 },
  );
}

/**
 * Handle the /oauth/callback endpoint.
 *
 * GitHub redirects here after the user authorizes. `state` must be one this
 * Worker signed for this browser at the consent step; anything else is refused
 * before the GitHub code is spent. We then exchange the code for GitHub tokens,
 * fetch the user profile, and complete the original OAuth authorization by
 * issuing our own authorization code.
 */
export async function handleGitHubCallback(
  request: Request,
  env: OAuthEnv,
  oauthHelpers: OAuthHelpers,
): Promise<Response> {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return new Response("Missing code or state", { status: 400 });
  }

  const stateData = await verifyToken(env.GITHUB_CLIENT_SECRET, state, "github", readBrowserCookie(request));
  if (!stateData) {
    return new Response("Invalid state parameter", { status: 400 });
  }
  const oauthRequest = stateData.r;

  // The signed client_id passed this gate at authorize. It is asked again because
  // completion fetches the document once more, and that fetch counts.
  const clientId = oauthRequest.clientId;
  const refused = clientMetadataGate(request, clientId, 400);
  if (refused) return refused;

  // Exchange GitHub code for tokens
  const tokenRes = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
    }),
  });

  const tokenData = (await tokenRes.json()) as {
    access_token?: string;
    refresh_token?: string;
    error?: string;
    error_description?: string;
  };

  if (tokenData.error || !tokenData.access_token) {
    return new Response(
      `GitHub token exchange failed: ${tokenData.error_description || tokenData.error}`,
      { status: 400 },
    );
  }

  // Fetch GitHub user profile
  const userRes = await fetch(GITHUB_USER_API, {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      "User-Agent": USER_AGENT,
      Accept: "application/vnd.github+json",
    },
  });

  if (!userRes.ok) {
    return new Response("Failed to fetch GitHub user profile", { status: 502 });
  }

  const user = (await userRes.json()) as { id: number; login: string };

  // Before any grant exists. The GitHub token just obtained is not kept.
  const membership = await checkOrgMembership(env, user);
  if (membership !== "member") return refuseSignIn(oauthRequest, membership);

  // Complete the original OAuth authorization with our provider
  const props: GitHubUserProps = {
    githubUserId: user.id,
    githubLogin: user.login,
    githubAccessToken: tokenData.access_token,
    githubRefreshToken: tokenData.refresh_token || "",
  };

  const metadataClient = isClientMetadataUrl(clientId);
  const completion = oauthHelpers.completeAuthorization({
    request: oauthRequest,
    userId: String(user.id),
    metadata: {
      label: `GitHub: ${user.login}`,
    },
    scope: oauthRequest.scope,
    props,
    // One document URL is shared by every installation of a client, so revoking
    // "this user's grants for this client" would sign the user out elsewhere. A
    // registered client_id stays per-installation and keeps the default.
    ...(metadataClient ? { revokeExistingGrants: false } : {}),
  });
  if (!metadataClient) return Response.redirect((await completion).redirectTo, 302);
  try {
    const { redirectTo } = await withClientMetadataDeadline(completion);
    return Response.redirect(redirectTo, 302);
  } catch (error) {
    console.warn("CIMD authorization refused:", error instanceof Error ? error.message : error);
    return clientMetadataError(400);
  }
}

/**
 * RFC 6749 section 4.1.2.1: the client learns of the refusal, and no code is issued.
 * The redirect URI was validated at authorize and carried here signed.
 */
function refuseSignIn(
  oauthRequest: AuthRequest,
  membership: Exclude<OrgMembership, "member">,
): Response {
  const refused = new URL(oauthRequest.redirectUri);
  if (membership === "not_member") {
    refused.searchParams.set("error", "access_denied");
    refused.searchParams.set("error_description", NOT_MEMBER_DESCRIPTION);
  } else {
    refused.searchParams.set("error", "temporarily_unavailable");
    refused.searchParams.set("error_description", UNCONFIRMED_DESCRIPTION);
  }
  if (oauthRequest.state) refused.searchParams.set("state", oauthRequest.state);
  return new Response(null, {
    status: 302,
    headers: { Location: refused.toString(), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

/**
 * Worker handler shape returned by createOAuthProvider. Hides the library's
 * `OAuthEnv & Record<string, unknown>` index-signature requirement so
 * downstream wiring can stay in terms of the caller's own Env type.
 */
export interface OAuthWrappedHandler<TEnv extends OAuthEnv> {
  fetch: (request: Request, env: TEnv, ctx: ExecutionContext) => Promise<Response>;
}

/**
 * Create the OAuthProvider instance.
 *
 * Generic over TEnv so callers wire in their own Worker Env type without
 * casting at the call site. All `Record<string, unknown>` index-signature
 * gymnastics live here, at the single boundary between the caller's Env and
 * the OAuthProvider library's generic constraint.
 *
 * The provider wraps the existing Worker default handler, adding OAuth
 * endpoints and protecting API routes. Non-OAuth routes pass through
 * to the defaultHandler.
 *
 * @param defaultHandler - The existing Worker fetch handler to wrap
 */
export function createOAuthProvider<TEnv extends OAuthEnv>(
  defaultHandler: ExportedHandler<TEnv>,
): OAuthWrappedHandler<TEnv> {
  type LibEnv = OAuthEnv & Record<string, unknown>;
  const libHandler = defaultHandler as unknown as ExportedHandler<LibEnv>;

  // Built per request: the token exchange callback receives no env, and the
  // membership check needs it. The library keeps no state on the instance.
  const providerFor = (env: TEnv) => new OAuthProvider<LibEnv>({
    // API routes protected by OAuth access tokens
    apiRoute: ["/mcp"],

    // The existing Worker handler serves as both apiHandler and defaultHandler
    apiHandler: libHandler as ExportedHandler<LibEnv> &
      Pick<Required<ExportedHandler<LibEnv>>, "fetch">,
    defaultHandler: libHandler,

    // OAuth endpoints
    authorizeEndpoint: "/oauth/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",

    // Accept URL-form client_ids. Takes effect, and is advertised in the server
    // metadata, only with the global_fetch_strictly_public compatibility flag.
    clientIdMetadataDocumentEnabled: true,

    // Token TTLs matching GitHub App token lifetimes
    // Access token: 1 hour (GitHub's ghu_ is 8h, but shorter is safer)
    accessTokenTTL: 3600,
    // Refresh token: 30 days (GitHub's ghr_ is 6mo)
    refreshTokenTTL: 30 * 24 * 3600,

    // PKCE: S256 only (OAuth 2.1 requirement for public clients)
    allowPlainPKCE: false,

    // Every refresh asks again whether the user is an organization member (issue
    // #320), so a grant issued earlier stops at its next refresh. A refusal throws
    // before the grant is touched; the wrapper below answers it.
    tokenExchangeCallback: async ({ grantType, props }) => {
      if (grantType !== GrantType.REFRESH_TOKEN) return;
      const { githubUserId, githubLogin } = props as GitHubUserProps;
      const membership = await checkOrgMembership(env, { id: githubUserId, login: githubLogin });
      if (membership !== "member") throw new OrgAccessRefused(membership);
    },
  });

  return {
    fetch: async (request, env, ctx) => {
      const forward = async () => {
        try {
          return await providerFor(env).fetch(request, env as unknown as LibEnv, ctx);
        } catch (error) {
          if (error instanceof OrgAccessRefused) return error.tokenResponse();
          throw error;
        }
      };
      if (request.method !== "POST" || new URL(request.url).pathname !== "/oauth/token") {
        return forward();
      }
      const clientId = await tokenRequestClientId(request);
      const refused = clientMetadataGate(request, clientId, 401);
      if (refused) return refused;
      if (!isClientMetadataUrl(clientId)) return forward();
      try {
        return await withClientMetadataDeadline(forward());
      } catch (error) {
        console.warn("CIMD token request refused:", error instanceof Error ? error.message : error);
        return clientMetadataError(401);
      }
    },
  };
}
