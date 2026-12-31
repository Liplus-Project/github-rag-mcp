import type { Env } from "./types.js";

/**
 * Authentication of every `/admin/*` endpoint (issue #429): the `ADMIN_TOKEN`
 * header must equal the Worker secret `ADMIN_TOKEN` exactly. An unset or blank
 * secret refuses everyone. `GITHUB_TOKEN` is not accepted: calling an admin
 * endpoint must not take a credential that also opens GitHub.
 */
export function isAdminRequest(request: Request, env: Pick<Env, "ADMIN_TOKEN">): boolean {
  return Boolean(env.ADMIN_TOKEN?.trim()) && request.headers.get("ADMIN_TOKEN") === env.ADMIN_TOKEN;
}
