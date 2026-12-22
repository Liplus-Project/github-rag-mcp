import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { Env } from "./types.js";
import {
  githubReadToken,
  hasGitHubReadCredential,
  signAppJwt,
  type GitHubReadEnv,
} from "./github-app-auth.js";
import { handleScheduled } from "./poller.js";
import { handlePushEvent } from "./webhook.js";
import { purgeLegacyDocVectors } from "./purge-legacy.js";
import { backfillIssueState } from "./backfill-issue-state.js";
import { backfillIssueIndex } from "./backfill-issue-index.js";

const PERSONAL_TOKEN = "personal-token";
const TOKEN_URL = /^https:\/\/api\.github\.com\/app\/installations\/(\d+)\/access_tokens$/;

let publicKey: CryptoKey;
let pkcs8Pem: string;
let pkcs1Pem: string;

function toPem(label: string, der: Uint8Array): string {
  const base64 = btoa(String.fromCharCode(...der));
  return `-----BEGIN ${label}-----\n${base64.match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;
}

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  publicKey = pair.publicKey;
  const pkcs8 = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  pkcs8Pem = toPem("PRIVATE KEY", pkcs8);
  // A 2048-bit PKCS#8 key is a 26-byte header followed by the PKCS#1 structure.
  expect(pkcs8[26]).toBe(0x30);
  pkcs1Pem = toPem("RSA PRIVATE KEY", pkcs8.slice(26));
});

// The cache is module state keyed on the App, installation and key, so a fresh
// installation ID gives each test an empty one.
let installation = 1000;
let env: GitHubReadEnv;
let tokensIssued: number;
/** Authorization header of every request that is not a token request. */
let reads: Array<{ url: string; authorization: string }>;
let errorLog: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  installation++;
  tokensIssued = 0;
  reads = [];
  env = {
    GITHUB_TOKEN: PERSONAL_TOKEN,
    GITHUB_APP_ID: "4242",
    GITHUB_APP_INSTALLATION_ID: String(installation),
    GITHUB_APP_PRIVATE_KEY: pkcs1Pem,
  };
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const logged = (): string => JSON.stringify(errorLog.mock.calls);

/** GitHub stand-in: issues one-hour tokens, and answers reads with `read`. */
function stubGitHub(
  opts: {
    token?: () => Response | Promise<Response>;
    read?: (url: string) => Response;
  } = {},
) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (TOKEN_URL.test(url)) {
      if (opts.token) return opts.token();
      tokensIssued++;
      return Response.json(
        {
          token: `installation-token-${tokensIssued}`,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        },
        { status: 201 },
      );
    }
    const authorization = (init?.headers as Record<string, string>)?.Authorization ?? "";
    reads.push({ url, authorization });
    return opts.read?.(url) ?? Response.json([]);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function decodePart(part: string): Uint8Array<ArrayBuffer> {
  const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

async function verifyJwt(jwt: string): Promise<{ header: unknown; payload: Record<string, unknown> }> {
  const [header, payload, signature] = jwt.split(".");
  const ok = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    publicKey,
    decodePart(signature),
    new TextEncoder().encode(`${header}.${payload}`),
  );
  expect(ok).toBe(true);
  const json = (part: string) => JSON.parse(new TextDecoder().decode(decodePart(part)));
  return { header: json(header), payload: json(payload) };
}

describe("signAppJwt", () => {
  it.each([
    ["PKCS#1 as GitHub downloads it", () => pkcs1Pem],
    ["PKCS#8", () => pkcs8Pem],
    ["CRLF line breaks", () => pkcs1Pem.replace(/\n/g, "\r\n")],
    ["literal \\n line breaks", () => pkcs1Pem.replace(/\n/g, "\\n")],
    ["line breaks collapsed to spaces", () => pkcs1Pem.replace(/\n/g, " ")],
    ["a byte order mark and surrounding blanks", () => `﻿\n${pkcs1Pem}\n\n`],
  ])("signs with a key in %s", async (_name, pem) => {
    const { header, payload } = await verifyJwt(await signAppJwt("4242", pem()));
    expect(header).toEqual({ alg: "RS256", typ: "JWT" });
    expect(payload.iss).toBe("4242");
  });

  it("stays inside GitHub's 10-minute limit and tolerates clock skew", async () => {
    const { payload } = await verifyJwt(await signAppJwt("4242", pkcs1Pem));
    const now = Date.now() / 1000;
    expect(payload.iat).toBeLessThan(now - 30);
    expect(payload.exp).toBeGreaterThan(now + 60);
    expect(payload.exp).toBeLessThan(now + 600);
  });

  it.each([
    ["blank", () => ""],
    ["not PEM", () => "super-secret-value"],
    ["an encrypted key", () => pkcs8Pem.replace(/PRIVATE KEY/g, "ENCRYPTED PRIVATE KEY")],
    ["a truncated key", () => toPem("RSA PRIVATE KEY", new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]))],
  ])("rejects %s without echoing the value", async (_name, pem) => {
    const error = (await signAppJwt("4242", pem()).catch((err: unknown) => err)) as Error;
    expect(error.message).toMatch(/^GITHUB_APP_PRIVATE_KEY /);
    expect(error.message).not.toContain("super-secret-value");
  });
});

describe("githubReadToken without the private key", () => {
  it("returns GITHUB_TOKEN and makes no request", async () => {
    const fetchMock = stubGitHub();
    delete env.GITHUB_APP_PRIVATE_KEY;
    expect(await githubReadToken(env)).toBe(PERSONAL_TOKEN);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(hasGitHubReadCredential(env)).toBe(true);
    expect(hasGitHubReadCredential({ ...env, GITHUB_TOKEN: "" })).toBe(false);
  });
});

describe("githubReadToken with the private key", () => {
  it("exchanges an App JWT for the installation's token", async () => {
    const fetchMock = stubGitHub();
    expect(await githubReadToken(env)).toBe("installation-token-1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url).match(TOKEN_URL)?.[1]).toBe(String(installation));
    expect(init?.method).toBe("POST");
    const authorization = (init?.headers as Record<string, string>).Authorization;
    expect((await verifyJwt(authorization.replace("Bearer ", ""))).payload.iss).toBe("4242");
    expect(hasGitHubReadCredential({ ...env, GITHUB_TOKEN: "" })).toBe(true);
  });

  it("reuses the token until five minutes before it expires", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const fetchMock = stubGitHub();
    const start = Date.now();
    await githubReadToken(env);
    vi.setSystemTime(start + 54 * 60 * 1000);
    expect(await githubReadToken(env)).toBe("installation-token-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 55 * 60 * 1000);
    expect(await githubReadToken(env)).toBe("installation-token-2");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not reuse a token across a changed key or App", async () => {
    stubGitHub();
    await githubReadToken(env);
    expect(await githubReadToken({ ...env, GITHUB_APP_PRIVATE_KEY: pkcs8Pem })).toBe("installation-token-2");
    expect(await githubReadToken({ ...env, GITHUB_APP_ID: "4243" })).toBe("installation-token-3");
  });

  it.each<[string, () => Response | Promise<Response>]>([
    ["GitHub refuses the JWT", () => Response.json({ message: "Bad credentials" }, { status: 401 })],
    ["the installation is gone", () => Response.json({ message: "Not Found" }, { status: 404 })],
    ["the network fails", () => Promise.reject(new Error("connection lost"))],
    ["the response is not JSON", () => new Response("leaked-token", { status: 201 })],
    ["the response has no token", () => Response.json({ expires_at: "2099-01-01T00:00:00Z" })],
    ["the response has no expiry", () => Response.json({ token: "leaked-token" })],
  ])("logs and throws, without the personal token, when %s", async (_name, token) => {
    stubGitHub({ token });
    await expect(githubReadToken(env)).rejects.toThrow();
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(logged()).toContain("installation token unavailable");
    for (const secret of ["leaked-token", PERSONAL_TOKEN, pkcs1Pem.split("\n")[1]]) {
      expect(logged()).not.toContain(secret);
    }
  });

  it("asks again after a failure", async () => {
    stubGitHub({ token: () => new Response("", { status: 502 }) });
    await expect(githubReadToken(env)).rejects.toThrow("502");
    stubGitHub();
    expect(await githubReadToken(env)).toBe("installation-token-1");
  });

  it.each([
    ["the key is blank", { GITHUB_APP_PRIVATE_KEY: "" }],
    ["the App ID is missing", { GITHUB_APP_ID: undefined }],
    ["the installation ID is not a number", { GITHUB_APP_INSTALLATION_ID: "1/../2" }],
  ])("makes no request when %s", async (_name, override) => {
    const fetchMock = stubGitHub();
    await expect(githubReadToken({ ...env, ...override })).rejects.toThrow(/GITHUB_APP_/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledTimes(1);
  });
});

describe("the surfaces that read GitHub", () => {
  const REPO = "acme/widgets";

  function workerEnv(): Env {
    const store = {
      fetch: async (request: Request) =>
        new URL(request.url).pathname === "/issues"
          ? Response.json([{ repo: REPO, number: 7, type: "pull_request" }])
          : new Response("", { status: 404 }),
    };
    return {
      ...env,
      POLL_REPOS: `${REPO},acme/second`,
      ISSUE_STORE: { idFromName: () => "id", get: () => store },
      DB_FTS: {
        prepare: () => ({
          bind: () => ({ all: async () => ({ results: [] }), first: async () => null, run: async () => ({}) }),
        }),
      },
      VECTORIZE: {},
    } as unknown as Env;
  }

  const cron = (expression: string, target = workerEnv()) =>
    handleScheduled(
      { cron: expression, scheduledTime: Date.now() } as ScheduledController,
      target,
      {} as ExecutionContext,
    );

  const push = (target = workerEnv()) =>
    handlePushEvent(
      {
        repository: { full_name: REPO, default_branch: "main" },
        ref: "refs/heads/main",
        head_commit: { id: "c1" },
        commits: [{ id: "c1", added: ["a.md"], modified: [], removed: [] }],
      },
      target,
      target.ISSUE_STORE.get("id" as unknown as DurableObjectId),
    );

  const surfaces: Array<[string, () => Promise<unknown>]> = [
    ["light cron", () => cron("0 * * * *")],
    ["comments cron", () => cron("15 * * * *")],
    ["diffs cron", () => cron("30 * * * *")],
    ["push webhook", () => push()],
    ["purge-legacy", () => purgeLegacyDocVectors(REPO, workerEnv(), { dryRun: true })],
    ["backfill-issue-state", () => backfillIssueState(REPO, workerEnv(), { dryRun: true })],
    ["backfill-issue-index", () => backfillIssueIndex(REPO, workerEnv(), { dryRun: true })],
  ];

  it.each(surfaces)("%s reads with the installation token from one token request", async (_name, run) => {
    stubGitHub({
      read: (url) => (url.includes("/git/trees/") ? Response.json({ sha: "t", tree: [], truncated: false }) : Response.json([])),
    });
    await run();
    expect(reads.length).toBeGreaterThan(0);
    expect(new Set(reads.map((r) => r.authorization))).toEqual(new Set(["Bearer installation-token-1"]));
    expect(tokensIssued).toBe(1);
  });

  it.each(surfaces)("%s reads nothing when the token cannot be obtained", async (_name, run) => {
    stubGitHub({ token: () => Response.json({ message: "Bad credentials" }, { status: 401 }) });
    await run().catch(() => undefined);
    expect(reads).toEqual([]);
    expect(logged()).toContain("installation token unavailable");
  });

  it.each(surfaces)("%s keeps reading with GITHUB_TOKEN while no key is registered", async (_name, run) => {
    delete env.GITHUB_APP_PRIVATE_KEY;
    stubGitHub({
      read: (url) => (url.includes("/git/trees/") ? Response.json({ sha: "t", tree: [], truncated: false }) : Response.json([])),
    });
    await run();
    expect(new Set(reads.map((r) => r.authorization))).toEqual(new Set([`Bearer ${PERSONAL_TOKEN}`]));
    expect(tokensIssued).toBe(0);
  });

  it.each(["0 * * * *", "15 * * * *", "30 * * * *"])(
    "cron %s stops after one failed token request",
    async (expression) => {
      const fetchMock = stubGitHub({ token: () => new Response("", { status: 401 }) });
      await cron(expression);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  /** GitHub answers that give every surface something to store. */
  function populatedGitHub(url: string): Response {
    const { pathname } = new URL(url);
    const at = new Date().toISOString();
    const user = { login: "octo" };
    if (pathname.includes("/git/trees/")) {
      return Response.json({ sha: "t", truncated: false, tree: [{ path: "a.md", type: "blob", sha: "b1", size: 3 }] });
    }
    if (pathname.includes("/contents/") || pathname.includes("/git/blobs/")) {
      return Response.json({ sha: "b1", size: 3, encoding: "base64", content: btoa("# A") });
    }
    if (pathname.endsWith("/comments") || pathname.endsWith("/reviews")) {
      return Response.json([{
        id: 5, body: "A comment", user, state: "APPROVED", path: "a.md", line: 1, commit_id: "c1",
        created_at: at, updated_at: at, submitted_at: at,
        issue_url: `https://api.github.com/repos/${REPO}/issues/7`,
        pull_request_url: `https://api.github.com/repos/${REPO}/pulls/7`,
      }]);
    }
    const issue = {
      number: 7, title: "An issue", body: "Body", state: "open", labels: [], milestone: null, assignees: [],
      created_at: at, updated_at: at, html_url: `https://github.com/${REPO}/issues/7`,
    };
    if (pathname.endsWith("/issues")) return Response.json([issue]);
    if (pathname.includes("/issues/")) return Response.json(issue);
    if (pathname.endsWith("/releases")) {
      return Response.json([{
        id: 1, tag_name: "v1", name: "v1", body: "Notes", prerelease: false, draft: false,
        created_at: at, published_at: at, html_url: `https://github.com/${REPO}/releases/tag/v1`,
      }]);
    }
    const commit = { sha: "c1", commit: { message: "A commit", author: { name: "octo", date: at }, committer: { date: at } } };
    if (pathname.endsWith("/commits")) return Response.json([commit]);
    if (pathname.includes("/commits/")) {
      return Response.json({ ...commit, author: user, files: [{ filename: "a.md", status: "modified", patch: "+a", sha: "b1" }] });
    }
    return Response.json([]);
  }

  /** Everything handed to a binding: the KV, D1, Vectorize, the Durable Object and the model. */
  function recordBindings(target: Env, sent: string[]): void {
    const note = (name: string, ...args: unknown[]) => { sent.push(`${name} ${JSON.stringify(args)}`); };
    const anyMethod = (name: string, answer: unknown) =>
      new Proxy({}, {
        get: (_target, method) => async (...args: unknown[]) => {
          note(`${name}.${String(method)}`, ...args);
          return answer;
        },
      });
    const plain = target.ISSUE_STORE.get("id" as unknown as DurableObjectId);
    const statement = {
      bind: (...args: unknown[]) => { note("D1.bind", ...args); return statement; },
      all: async () => ({ results: [] }),
      first: async () => null,
      run: async () => ({ meta: { changes: 0 } }),
    };
    Object.assign(target, {
      OAUTH_KV: anyMethod("KV", null),
      VECTORIZE: anyMethod("Vectorize", []),
      AI: anyMethod("AI", { data: [[0.1]] }),
      DB_FTS: {
        prepare: (sql: string) => { note("D1.prepare", sql); return statement; },
        batch: async (statements: unknown[]) => statements.map(() => ({ results: [], meta: { changes: 0 } })),
      },
      ISSUE_STORE: {
        idFromName: (name: string) => { note("DO.idFromName", name); return "id"; },
        get: () => ({
          fetch: async (request: Request) => {
            note(`DO.${request.method}`, request.url, [...request.headers], await request.clone().text());
            return plain.fetch(request);
          },
        }),
      },
    });
  }

  it.each([
    ["light cron", (e: Env) => cron("0 * * * *", e)],
    ["comments cron", (e: Env) => cron("15 * * * *", e)],
    ["diffs cron", (e: Env) => cron("30 * * * *", e)],
    ["push webhook", (e: Env) => push(e)],
    ["purge-legacy", (e: Env) => purgeLegacyDocVectors(REPO, e)],
    ["backfill-issue-state", (e: Env) => backfillIssueState(REPO, e)],
    ["backfill-issue-index", (e: Env) => backfillIssueIndex(REPO, e)],
  ])("%s puts the installation token in no store, log or answer", async (_name, run) => {
    const secrets = ["installation-token-", "eyJ", pkcs1Pem.split("\n")[1]];
    const logs = [errorLog, vi.mocked(console.log), vi.mocked(console.warn)];
    const refused = () => new Response("refused", { status: 500 });
    for (const read of [populatedGitHub, refused]) {
      const target = workerEnv();
      const sent: string[] = [];
      recordBindings(target, sent);
      stubGitHub({ read });
      const answer = await run(target).catch((err: unknown) => String(err));

      expect(reads.at(-1)?.authorization).toMatch(/^Bearer installation-token-/);
      if (read === populatedGitHub) expect(sent.filter((line) => !line.startsWith("DO.GET")).length).toBeGreaterThan(0);
      const seen = [...sent, JSON.stringify(answer) ?? "", ...logs.map((log) => JSON.stringify(log.mock.calls))].join("\n");
      for (const secret of secrets) expect(seen).not.toContain(secret);
    }
  });

  it("wiki cron makes no token request and runs without a usable App", async () => {
    const tokenRequest = vi.fn(() => new Response("", { status: 401 }));
    stubGitHub({ token: tokenRequest, read: () => new Response("", { status: 404 }) });
    await cron("45 * * * *");
    expect(tokenRequest).not.toHaveBeenCalled();
    expect(reads.length).toBeGreaterThan(0);
  });

  it("cron runs on the App alone, and stops when no credential is configured", async () => {
    env.GITHUB_TOKEN = "";
    stubGitHub();
    await cron("30 * * * *");
    expect(reads.length).toBeGreaterThan(0);

    reads = [];
    delete env.GITHUB_APP_PRIVATE_KEY;
    await cron("30 * * * *");
    expect(reads).toEqual([]);
    expect(logged()).toContain("GITHUB_TOKEN not configured");
  });

  // index.ts and backfill-doc-sparse.ts compare it with the admin header.
  it("leave env.GITHUB_TOKEN to admin authentication and the fallback mode", () => {
    const sources = import.meta.glob(["./**/*.ts", "!./**/*.test.ts", "!./**/*.d.ts"], {
      query: "?raw",
      import: "default",
      eager: true,
    });
    const users = Object.entries(sources)
      .filter(([, source]) => source.includes("env.GITHUB_TOKEN"))
      .map(([path]) => path);
    expect(users.sort()).toEqual(["./backfill-doc-sparse.ts", "./github-app-auth.ts", "./index.ts"]);
  });
});
