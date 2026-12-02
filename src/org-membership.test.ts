import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOGIN_ORG,
  OrgAccessRefused,
  checkOrgMembership,
  loginOrg,
  type OrgMembershipEnv,
} from "./org-membership.js";

const USER = { id: 4242, login: "synthetic-user" };
const ENV: OrgMembershipEnv = { GITHUB_TOKEN: "synthetic-read-token" };

/** A fetcher that records each URL and answers with `answer`. */
function fakeGitHub(answer: () => Response | Promise<Response>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return answer();
  };
  return { calls, fetcher };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("loginOrg", () => {
  it("defaults to Liplus-Project and takes LOGIN_ORG when set", () => {
    expect(DEFAULT_LOGIN_ORG).toBe("Liplus-Project");
    expect(loginOrg({})).toBe("Liplus-Project");
    expect(loginOrg({ LOGIN_ORG: "  " })).toBe("Liplus-Project");
    expect(loginOrg({ LOGIN_ORG: " other-org " })).toBe("other-org");
  });
});

describe("checkOrgMembership", () => {
  it("asks the membership of the configured organization with the Worker's read token", async () => {
    const { calls, fetcher } = fakeGitHub(() => Response.json({ state: "active", user: { id: USER.id } }));
    expect(await checkOrgMembership({ ...ENV, LOGIN_ORG: "other-org" }, USER, fetcher)).toBe("member");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.github.com/orgs/other-org/memberships/synthetic-user");
    expect(new Headers(calls[0].init?.headers).get("Authorization")).toBe("Bearer synthetic-read-token");
  });

  it("admits only an active membership of the same user id", async () => {
    const answer = (body: unknown) => fakeGitHub(() => Response.json(body)).fetcher;
    expect(await checkOrgMembership(ENV, USER, answer({ state: "pending", user: { id: USER.id } }))).toBe("not_member");
    expect(await checkOrgMembership(ENV, USER, answer({ state: "active", user: { id: USER.id + 1 } }))).toBe("not_member");
    expect(await checkOrgMembership(ENV, USER, answer({ state: "active" }))).toBe("not_member");
  });

  it("reads 404 as not a member", async () => {
    const { fetcher } = fakeGitHub(() => new Response("Not Found", { status: 404 }));
    expect(await checkOrgMembership(ENV, USER, fetcher)).toBe("not_member");
  });

  it.each([403, 401, 500, 502])("reads %i as unconfirmed", async (status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetcher } = fakeGitHub(() => new Response("no", { status }));
    expect(await checkOrgMembership(ENV, USER, fetcher)).toBe("unknown");
  });

  it("reads a network failure or an unreadable body as unconfirmed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = async () => {
      throw new Error("network down");
    };
    expect(await checkOrgMembership(ENV, USER, failing)).toBe("unknown");
    const garbled = fakeGitHub(() => new Response("not json", { status: 200 })).fetcher;
    expect(await checkOrgMembership(ENV, USER, garbled)).toBe("unknown");
  });

  it("refuses without asking when no read credential is configured", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls, fetcher } = fakeGitHub(() => Response.json({ state: "active", user: { id: USER.id } }));
    expect(await checkOrgMembership({ GITHUB_TOKEN: "" }, USER, fetcher)).toBe("unknown");
    expect(calls).toEqual([]);
  });

  it("refuses without asking when LOGIN_ORG is not an organization name", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { calls, fetcher } = fakeGitHub(() => Response.json({ state: "active", user: { id: USER.id } }));
    expect(await checkOrgMembership({ ...ENV, LOGIN_ORG: "a/b" }, USER, fetcher)).toBe("unknown");
    expect(calls).toEqual([]);
  });

  it("refuses without asking for a login that is not an account name", async () => {
    const { calls, fetcher } = fakeGitHub(() => Response.json({ state: "active", user: { id: USER.id } }));
    expect(await checkOrgMembership(ENV, { id: USER.id, login: "../x" }, fetcher)).toBe("not_member");
    expect(calls).toEqual([]);
  });

  it("refuses when the App installation token cannot be obtained", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetcher } = fakeGitHub(() => Response.json({ state: "active", user: { id: USER.id } }));
    // Registered key without the App ids: the installation token is unavailable.
    expect(await checkOrgMembership({ ...ENV, GITHUB_APP_PRIVATE_KEY: "key" }, USER, fetcher)).toBe("unknown");
  });
});

describe("OrgAccessRefused", () => {
  it("answers a non-member's refresh with invalid_grant and an unconfirmed one with 503", async () => {
    const notMember = new OrgAccessRefused("not_member").tokenResponse();
    expect(notMember.status).toBe(400);
    expect(((await notMember.json()) as { error: string }).error).toBe("invalid_grant");
    const unknown = new OrgAccessRefused("unknown").tokenResponse();
    expect(unknown.status).toBe(503);
    expect(((await unknown.json()) as { error: string }).error).toBe("server_error");
  });
});
