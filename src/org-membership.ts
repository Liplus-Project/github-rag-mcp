/**
 * Who may sign in (issue #320): active members of one GitHub organization.
 *
 * Asked at the OAuth callback and at every refresh, with the Worker's own GitHub read
 * token (`./github-app-auth.ts`), not the signed-in user's. That token is fresh at
 * refresh time, when the user's stored GitHub token may have expired, and it reads
 * private membership. With the installation token, the App needs the organization
 * permission "Members: read" (`GET /orgs/{org}/memberships/{username}`).
 *
 * Fail closed: anything that is not a confirmed active membership refuses. The answer
 * distinguishes "not a member" from "could not be confirmed" only so that the caller
 * can say which; both refuse.
 */

import { githubReadToken, hasGitHubReadCredential } from "./github-app-auth.js";

/** Settings the check reads. The Worker's `Env` carries all of them. */
export interface OrgMembershipEnv {
  GITHUB_TOKEN: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Organization whose active members may sign in (`[vars]`). Unset or blank: `DEFAULT_LOGIN_ORG`. */
  LOGIN_ORG?: string;
}

export const DEFAULT_LOGIN_ORG = "Liplus-Project";

export type OrgMembership = "member" | "not_member" | "unknown";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** GitHub account and organization names: alphanumerics and hyphens, at most 39. */
const GITHUB_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

export function loginOrg(env: Pick<OrgMembershipEnv, "LOGIN_ORG">): string {
  return env.LOGIN_ORG?.trim() || DEFAULT_LOGIN_ORG;
}

/**
 * `member` only for `state: "active"` on the same numeric user id. A login renamed since
 * sign-in no longer matches, and refuses until the user signs in again.
 */
export async function checkOrgMembership(
  env: OrgMembershipEnv,
  user: { id: number; login: string },
  fetcher: Fetch = fetch,
): Promise<OrgMembership> {
  const org = loginOrg(env);
  if (!GITHUB_NAME.test(org)) {
    console.error("Organization membership not checked: LOGIN_ORG is not an organization name");
    return "unknown";
  }
  if (!Number.isSafeInteger(user.id) || !GITHUB_NAME.test(user.login)) return "not_member";
  if (!hasGitHubReadCredential(env)) {
    console.error("Organization membership not checked: no GitHub read credential is configured");
    return "unknown";
  }

  let token: string;
  try {
    // Logs its own failure.
    token = await githubReadToken(env, fetcher);
  } catch {
    return "unknown";
  }

  let resp: Response;
  try {
    resp = await fetcher(
      `https://api.github.com/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(user.login)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "github-rag-mcp",
        },
      },
    );
  } catch (err) {
    console.error("Organization membership check failed:", err instanceof Error ? err.message : String(err));
    return "unknown";
  }

  if (resp.status === 404) return "not_member";
  if (!resp.ok) {
    console.error(`Organization membership check answered ${resp.status}`);
    return "unknown";
  }
  const body = (await resp.json().catch(() => null)) as {
    state?: unknown;
    user?: { id?: unknown } | null;
  } | null;
  if (!body || typeof body.state !== "string") return "unknown";
  return body.state === "active" && body.user?.id === user.id ? "member" : "not_member";
}

/**
 * Thrown from the token exchange callback when a refresh is refused, and turned into a
 * response by the wrapper in `./oauth.ts`: the library has no way to refuse from there.
 */
export class OrgAccessRefused extends Error {
  constructor(readonly membership: Exclude<OrgMembership, "member">) {
    super(`Organization membership: ${membership}`);
    this.name = "OrgAccessRefused";
  }

  /** Token endpoint answer: `invalid_grant` for a non-member, 503 when unconfirmed. */
  tokenResponse(): Response {
    return this.membership === "not_member"
      ? Response.json(
        { error: "invalid_grant", error_description: NOT_MEMBER_DESCRIPTION },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      )
      : Response.json(
        { error: "server_error", error_description: UNCONFIRMED_DESCRIPTION },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      );
  }
}

export const NOT_MEMBER_DESCRIPTION = "Not an active member of the organization this server admits";
export const UNCONFIRMED_DESCRIPTION = "Organization membership could not be confirmed";
