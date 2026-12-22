import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import type { Env } from "./types.js";
import { githubReadToken } from "./github-app-auth.js";
import { handleScheduled } from "./poller.js";
import wranglerToml from "../wrangler.toml?raw";
import { INVOCATION_LIMITS, INVOCATION_RESERVE, RunBudget } from "./run-budget.js";
import {
  diffVectorId,
  docVectorId,
  issueCommentVectorId,
  releaseVectorId,
  vectorId,
  wikiDocVectorId,
} from "./pipeline.js";

const LIGHT = "0 * * * *";
const COMMENTS = "15 * * * *";
const DIFFS = "30 * * * *";
const WIKI = "45 * * * *";
const HOUR = 3_600_000;

let privateKey: string;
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
  const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
  privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
});

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RunBudget", () => {
  const budget = () =>
    new RunBudget({ external: 10, internal: 20, d1: 5 }, { external: 1, internal: 2, d1: 1 });

  it("admits work up to the limit minus the reserve, on each class", () => {
    const b = budget();
    expect(b.fits({ external: 9 })).toBe(true);
    expect(b.fits({ external: 10 })).toBe(false);
    expect(b.fits({ d1: 4 })).toBe(true);
    expect(b.fits({ d1: 5 })).toBe(false);
    b.spend({ d1: 3, internal: 12 });
    expect(b.spent).toEqual({ external: 0, internal: 15, d1: 3 });
    expect(b.fits({ internal: 3 })).toBe(true);
    expect(b.fits({ internal: 3, d1: 1 })).toBe(false);
  });

  it("admits nothing once the platform has rejected a request", async () => {
    const b = budget();
    vi.stubGlobal("fetch", async () => {
      throw new Error("Too many subrequests by single Worker invocation.");
    });
    await expect(b.fetch("https://api.github.com/x")).rejects.toThrow("Too many subrequests");
    expect(b.exhausted).toBe(true);
    expect(b.fits({})).toBe(false);
    expect(b.remaining("internal")).toBe(0);
  });

  it("keeps admitting after an ordinary network error, which still counts", async () => {
    const b = budget();
    vi.stubGlobal("fetch", async () => {
      throw new Error("Network connection lost.");
    });
    await expect(b.fetch("https://api.github.com/x")).rejects.toThrow("lost");
    expect(b.spent.external).toBe(1);
    expect(b.fits({ external: 8 })).toBe(true);
  });

  it("counts a redirected response as two requests", async () => {
    const b = budget();
    vi.stubGlobal("fetch", async () =>
      Object.defineProperty(new Response("ok"), "redirected", { value: true }),
    );
    await b.fetch("https://api.github.com/renamed");
    expect(b.spent.external).toBe(2);
  });

  it("counts the App token request, and not a cached token", async () => {
    const b = budget();
    const env = {
      GITHUB_TOKEN: "t",
      GITHUB_APP_ID: "1",
      GITHUB_APP_INSTALLATION_ID: "311001",
      GITHUB_APP_PRIVATE_KEY: privateKey,
    };
    vi.stubGlobal("fetch", async () =>
      Response.json({ token: "x", expires_at: new Date(Date.now() + HOUR).toISOString() }),
    );
    await githubReadToken(env, b.fetch);
    expect(b.spent.external).toBe(1);
    await githubReadToken(env, b.fetch);
    expect(b.spent.external).toBe(1);
  });

  it("counts bindings by class, and a D1 batch as one query", async () => {
    const b = budget();
    const batched: unknown[][] = [];
    const statement = { bind: () => statement, run: async () => ({}), all: async () => ({}) };
    const env = b.meter({
      AI: { run: async () => ({}) },
      VECTORIZE: { upsert: async () => ({}) },
      DB_FTS: {
        prepare: () => statement,
        batch: async (statements: unknown[]) => void batched.push(statements),
      },
    } as unknown as Env);
    const store = b.meterStore({ fetch: async () => new Response() } as unknown as DurableObjectStub);

    await env.AI.run("@cf/baai/bge-m3", { text: ["x"] });
    expect(b.spent).toEqual({ external: 1, internal: 0, d1: 0 });
    await env.VECTORIZE.upsert([]);
    await store.fetch(new Request("http://store/x"));
    expect(b.spent).toEqual({ external: 1, internal: 2, d1: 0 });
    await env.DB_FTS.prepare("q").bind(1).run();
    expect(b.spent).toEqual({ external: 1, internal: 3, d1: 1 });
    await env.DB_FTS.batch([env.DB_FTS.prepare("a").bind(1), env.DB_FTS.prepare("b")]);
    expect(b.spent).toEqual({ external: 1, internal: 4, d1: 2 });
    // The native statements reach the binding, not the counting wrappers.
    expect(batched).toEqual([[statement, statement]]);
    expect(batched[0][0]).toBe(statement);
  });
});

// ── Whole cron runs against a platform that enforces the limits itself ───────
//
// Everything above the bindings is real: `handleScheduled`, the pollers and the
// pipelines. The stand-ins count on their own and reject past the limit the way
// production does, so a unit the poller forgot to count, or admitted too early,
// shows up as a rejection.

interface RepoWorld {
  issues: number;
  releases: number;
  docs: number;
  /** Comment count per issue, most recently updated issue first. */
  comments: number[];
  /** File count per commit, oldest first. */
  commits: number[];
  wikiPages: number;
}

const QUIET: RepoWorld = {
  issues: 2,
  releases: 1,
  docs: 1,
  comments: [4, 3],
  commits: [1, 1, 1, 8],
  wikiPages: 3,
};

/** Seven repositories, the third one with the backlog (the production shape). */
const WORLD: Record<string, RepoWorld> = Object.fromEntries(
  Array.from({ length: 7 }, (_, i) => [`acme/r${i}`, { ...QUIET }]),
);
WORLD["acme/r3"] = {
  issues: 70,
  releases: 4,
  docs: 12,
  comments: [12, 9, 4, 1],
  commits: [1, 30, 2, 3, 1, 8],
  wikiPages: 60,
};
const REPOS = Object.keys(WORLD);

const ITEM_BASE = Date.UTC(2026, 0, 1);
const at = (n: number): string => new Date(ITEM_BASE + n * 60_000).toISOString();
/** A patch long enough that a Workers AI batch holds two files. */
const PATCH = "あ".repeat(8000);

function makePlatform(world: Record<string, RepoWorld>) {
  const used = { external: 0, internal: 0, d1: 0 };
  const rejections: string[] = [];
  /** Repositories each run reached, in order, by outbound request. */
  let reached: string[] = [];
  let tokenRequests = 0;

  const charge = (kind: keyof typeof used, what: string): void => {
    used[kind]++;
    if (used[kind] > INVOCATION_LIMITS[kind]) {
      rejections.push(`${kind}: ${what}`);
      throw new Error("Too many subrequests by single Worker invocation.");
    }
  };

  const indexed = new Set<string>();
  const watermarks = new Map<string, { repo: string; lastPolledAt: string; etag?: string }>();
  const records = new Map<string, Record<string, unknown>>();

  const issue = (repo: string, n: number) => ({
    number: n,
    title: `issue ${n}`,
    body: `body of ${repo}#${n}`,
    state: "open",
    labels: [],
    milestone: null,
    assignees: [],
    created_at: at(n),
    updated_at: at(n),
    html_url: "",
  });

  const list = (init: RequestInit | undefined, body: unknown): Response => {
    const text = JSON.stringify(body);
    const etag = `W/"${text.length}"`;
    const sent = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
    return sent === etag
      ? new Response(null, { status: 304 })
      : new Response(text, { headers: { etag } });
  };

  const answer = (url: URL, init?: RequestInit): Response => {
    const path = url.pathname;
    if (path.endsWith("/access_tokens")) {
      tokenRequests++;
      // Past the renewal margin: every read of a run renews, the worst case.
      const expires = new Date(Date.now() + tokenLifetime).toISOString();
      return Response.json({ token: "x", expires_at: expires });
    }
    const repo = /acme\/r\d+/.exec(path)![0];
    if (reached.at(-1) !== repo) reached.push(repo);
    const w = world[repo];

    if (path.endsWith(".wiki.git/info/refs")) return new Response("ok");
    if (path.endsWith("/wiki/_pages")) {
      return new Response(
        wikiSlugs(w).map((s) => `<a href="/${repo}/wiki/${s}">${s}</a>`).join("\n"),
      );
    }
    if (url.hostname === "raw.githubusercontent.com") {
      const name = path.split("/").at(-1)!;
      return wikiSlugs(w).includes(name.replace(/\.md$/, ""))
        ? new Response(`content of ${repo} ${name}`)
        : new Response("", { status: 404 });
    }

    const rest = path.slice(path.indexOf(repo) + repo.length + 1).split("/");
    if (rest[0] === "issues" && rest.length === 1) {
      const since = url.searchParams.get("since");
      const page = Number(url.searchParams.get("page"));
      const all = Array.from({ length: w.issues }, (_, i) => issue(repo, i + 1)).filter(
        (i) => !since || i.updated_at > since,
      );
      return list(init, all.slice((page - 1) * 100, page * 100));
    }
    if (rest[0] === "issues" && rest[2] === "comments") {
      const n = Number(rest[1]);
      return Response.json(
        Array.from({ length: w.comments[w.issues - n] ?? 0 }, (_, i) => ({
          id: n * 100 + i,
          body: `a long enough comment ${n} ${i}`,
          user: { login: "dev" },
          created_at: at(n),
          updated_at: at(n),
        })),
      );
    }
    if (rest[0] === "releases") {
      return list(
        init,
        Array.from({ length: w.releases }, (_, i) => ({
          id: i,
          tag_name: `v${i}`,
          name: `v${i}`,
          body: "notes",
          prerelease: false,
          created_at: at(i),
          published_at: at(i),
        })),
      );
    }
    if (rest[0] === "git") {
      const tree = Array.from({ length: w.docs }, (_, i) => ({
        path: `d${i}.md`,
        type: "blob",
        sha: `blob${i}`,
      }));
      return list(init, { sha: "t", truncated: false, tree });
    }
    if (rest[0] === "contents") return Response.json({ content: btoa("# doc"), encoding: "base64" });
    if (rest[0] === "commits" && rest.length === 1) {
      const since = url.searchParams.get("since") ?? "";
      const until = url.searchParams.get("until") ?? "9";
      const all = w.commits
        .map((_, i) => ({ sha: `c${i}`, commit: { author: { date: at(i) } } }))
        .filter((c) => c.commit.author.date > since && c.commit.author.date <= until)
        .reverse();
      return Response.json(all.slice(0, Number(url.searchParams.get("per_page"))));
    }
    if (rest[0] === "commits") {
      const i = Number(rest[1].slice(1));
      return Response.json({
        sha: rest[1],
        commit: { message: "m", author: { date: at(i) } },
        files: Array.from({ length: w.commits[i] }, (_, f) => ({
          filename: `f${f}.ts`,
          status: "modified",
          patch: PATCH,
        })),
      });
    }
    throw new Error(`unexpected request: ${url}`);
  };

  const store = {
    async fetch(request: Request): Promise<Response> {
      charge("internal", "store");
      const url = new URL(request.url);
      const q = url.searchParams;
      const repo = q.get("repo") ?? "";
      const of = (kind: string) =>
        [...records].filter(([k]) => k.startsWith(`${kind}|${repo}|`)).map(([, v]) => v);
      const found = (value: unknown) =>
        value ? Response.json(value) : new Response("", { status: 404 });
      if (request.method === "POST") {
        const body = (await request.json()) as Record<string, string>;
        if (url.pathname === "/watermark") {
          watermarks.set(body.repo, body as never);
        } else {
          const kind = url.pathname.replace("/upsert", "").replace(/^-/, "") || "issue";
          const id =
            body.number && kind === "issue"
              ? body.number
              : (body.tagName ?? body.path ?? body.pageName ?? body.commentId ??
                (body.commitSha && `${body.commitSha}/${body.filePath}`));
          records.set(`${kind}|${body.repo}|${id}`, body);
        }
        return new Response("ok");
      }
      switch (url.pathname) {
        case "/watermark":
          return found(watermarks.get(repo));
        case "/issue":
          return found(records.get(`issue|${repo}|${q.get("number")}`));
        case "/release":
          return found(records.get(`release|${repo}|${q.get("tag_name")}`));
        case "/comment":
          return found(records.get(`comment|${repo}|${q.get("comment_id")}`));
        case "/docs":
          return Response.json(of("doc"));
        case "/wiki-docs":
          return Response.json(of("wiki-doc"));
        case "/diffs":
          return Response.json(of("diff").filter((d) => d.commitSha === q.get("commit_sha")));
        case "/issues":
          return Response.json(
            Array.from({ length: world[repo].issues }, (_, i) => ({
              number: world[repo].issues - i,
              type: "issue",
            })).slice(0, Number(q.get("limit"))),
          );
      }
      throw new Error(`unexpected store request: ${url}`);
    },
  };

  const statement = (sql: string, params: unknown[] = []) => {
    const query = async () => {
      charge("d1", sql);
      charge("internal", sql);
      if (sql.includes("INSERT INTO search_docs")) indexed.add(String(params[0]));
      return { results: [] };
    };
    return { bind: (...p: unknown[]) => statement(sql, p), run: query, all: query, first: query };
  };

  const env = {
    GITHUB_TOKEN: "t",
    GITHUB_APP_ID: "1",
    GITHUB_APP_INSTALLATION_ID: String(Math.floor(Math.random() * 1e9)),
    GITHUB_APP_PRIVATE_KEY: privateKey,
    POLL_REPOS: Object.keys(world).join(","),
    ISSUE_STORE: { idFromName: () => "id", get: () => store },
    AI: {
      run: async (_model: string, input: { text: string[] }) => {
        charge("external", "AI");
        return { data: input.text.map(() => [0.1]) };
      },
    },
    VECTORIZE: {
      upsert: async () => charge("internal", "Vectorize"),
      getByIds: async () => {
        charge("internal", "Vectorize");
        return [];
      },
    },
    DB_FTS: {
      prepare: (sql: string) => statement(sql),
      batch: async () => {
        charge("d1", "batch");
        charge("internal", "batch");
      },
    },
  } as unknown as Env;

  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    charge("external", url.pathname);
    return answer(url, init);
  });

  let tokenLifetime = HOUR;

  return {
    indexed,
    watermarks,
    records,
    rejections,
    setTokenLifetime: (ms: number) => (tokenLifetime = ms),
    /** One invocation; returns what it used and the repos it reached. */
    async run(cron: string, hour: number) {
      Object.assign(used, { external: 0, internal: 0, d1: 0 });
      reached = [];
      tokenRequests = 0;
      await handleScheduled(
        { cron, scheduledTime: hour * HOUR } as ScheduledController,
        env,
        {} as ExecutionContext,
      );
      return { used: { ...used }, reached: [...new Set(reached)], tokenRequests };
    },
  };
}

const wikiSlugs = (w: RepoWorld): string[] => [
  "Home",
  ...Array.from({ length: w.wikiPages - 1 }, (_, i) => `p${String(i).padStart(2, "0")}`),
];

/** Start the forward phase below every commit and the backfill at its end, so only
 *  the forward phase has work. */
function seedDiffWatermarks(p: ReturnType<typeof makePlatform>): void {
  for (const repo of REPOS) {
    p.watermarks.set(`diffs:${repo}`, { repo, lastPolledAt: at(-10) });
    p.watermarks.set(`diffs_backfill:${repo}`, { repo, lastPolledAt: at(-10) });
  }
}

/** Vector IDs the index must hold once a cron has caught up. */
async function expectedIndex(cron: string, world = WORLD): Promise<string[]> {
  const ids: Promise<string>[] = [];
  for (const [repo, w] of Object.entries(world)) {
    if (cron === LIGHT) {
      for (let n = 1; n <= w.issues; n++) ids.push(vectorId(repo, n));
      for (let i = 0; i < w.releases; i++) ids.push(releaseVectorId(repo, `v${i}`));
      for (let i = 0; i < w.docs; i++) ids.push(docVectorId(repo, `d${i}.md`));
    } else if (cron === COMMENTS) {
      w.comments.forEach((count, i) => {
        for (let c = 0; c < count; c++) {
          ids.push(issueCommentVectorId(repo, (w.issues - i) * 100 + c));
        }
      });
    } else if (cron === DIFFS) {
      w.commits.forEach((files, i) => {
        for (let f = 0; f < files; f++) ids.push(diffVectorId(repo, `c${i}`, `f${f}.ts`));
      });
    } else {
      for (const slug of wikiSlugs(w)) ids.push(wikiDocVectorId(repo, slug));
    }
  }
  return Promise.all(ids);
}

describe("cron dispatch by expression", () => {
  /** Two repositories with something to index on every surface, small enough that
   *  each cron finishes in one run. */
  const world = { "acme/r0": { ...QUIET }, "acme/r1": { ...QUIET } };
  const repos = Object.keys(world);

  // Exact sets, both ways: a surface missing from its cron and a surface that ran
  // on another's cron each change one of them.
  it.each([
    [LIGHT, "issues, releases and docs", ["issue", "release", "doc"], ["", "releases:", "docs:"]],
    [COMMENTS, "comments", ["comment"], ["comments:"]],
    [DIFFS, "commit diffs", ["diff"], ["diffs:", "diffs_backfill:"]],
    [WIKI, "the Wiki", ["wiki-doc"], ["wiki:", "wiki-lap:"]],
  ])("processes only its own surfaces on %s: %s", async (cron, _surfaces, kinds, states) => {
    const p = makePlatform(world);
    await p.run(cron, 0);

    expect([...p.indexed].sort()).toEqual((await expectedIndex(cron, world)).sort());
    const recorded = new Set([...p.records.keys()].map((k) => k.split("|").slice(0, 2).join("|")));
    expect([...recorded].sort()).toEqual(
      repos.flatMap((repo) => kinds.map((kind) => `${kind}|${repo}`)).sort(),
    );
    expect([...p.watermarks.keys()].sort()).toEqual(
      repos.flatMap((repo) => states.map((state) => `${state}${repo}`)).sort(),
    );
  });

  it.each(["5 * * * *", "0 0 * * *", "*/15 * * * *", ""])(
    "requests and writes nothing on the unknown expression '%s', and logs it",
    async (cron) => {
      const p = makePlatform(world);
      const { used, reached, tokenRequests } = await p.run(cron, 0);

      expect(reached).toEqual([]);
      expect(tokenRequests).toBe(0);
      expect(used).toEqual({ external: 0, internal: 0, d1: 0 });
      expect(vi.mocked(console.warn).mock.calls.map(String)).toEqual([
        expect.stringContaining(`"${cron}"`),
      ]);
    },
  );

  it.each([
    ["POLL_REPOS is empty", { GITHUB_TOKEN: "t" }],
    ["no GitHub credential is set", { POLL_REPOS: "acme/r0" }],
  ])("logs only the unknown expression when %s", async (_name, env) => {
    await handleScheduled(
      { cron: "5 * * * *", scheduledTime: 0 } as ScheduledController,
      env as unknown as Env,
      {} as ExecutionContext,
    );

    expect(vi.mocked(console.warn).mock.calls.map(String)).toEqual([
      expect.stringContaining('"5 * * * *"'),
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("is scheduled on exactly the four expressions it handles", () => {
    const crons = /^crons = (\[.*\])/m.exec(wranglerToml)![1];
    expect(JSON.parse(crons)).toEqual([LIGHT, COMMENTS, DIFFS, WIKI]);
  });
});

describe("cron runs under the platform limits", () => {
  it.each([
    ["light", LIGHT, 7],
    ["comments", COMMENTS, 7],
    ["diffs", DIFFS, 14],
    ["wiki", WIKI, 14],
  ])("%s stops before every limit and still indexes everything", async (_name, cron, runs) => {
    const p = makePlatform(WORLD);
    seedDiffWatermarks(p);
    const reachedBy = new Map<string, number>();
    let firstRunMissing = 0;
    const expected = await expectedIndex(cron);

    for (let hour = 0; hour < runs; hour++) {
      const { used, reached } = await p.run(cron, hour);
      for (const kind of ["external", "internal", "d1"] as const) {
        expect(used[kind]).toBeLessThanOrEqual(INVOCATION_LIMITS[kind]);
      }
      for (const repo of reached) reachedBy.set(repo, (reachedBy.get(repo) ?? 0) + 1);
      if (hour === 0) firstRunMissing = expected.filter((id) => !p.indexed.has(id)).length;
    }

    expect(p.rejections).toEqual([]);
    // The backlog did not fit one run, so the deferral was really exercised.
    expect(firstRunMissing).toBeGreaterThan(0);
    // Nothing was lost on the way: every item is on the index.
    expect(expected.filter((id) => !p.indexed.has(id))).toEqual([]);
    expect([...reachedBy.keys()].sort()).toEqual(REPOS);
  });

  it("reaches every repo within one rotation although each run has work for one only", async () => {
    // Every repo holds more than a run can take, so a fixed order would serve the
    // head of the list forever.
    const heavy = Object.fromEntries(REPOS.map((r) => [r, { ...QUIET, issues: 400 }]));
    const p = makePlatform(heavy);
    const leaders: string[] = [];
    for (let hour = 0; hour < REPOS.length; hour++) {
      const { reached } = await p.run(LIGHT, hour);
      leaders.push(reached[0]);
      expect(reached.length).toBeLessThan(REPOS.length);
    }
    expect([...leaders].sort()).toEqual(REPOS);
    expect(p.rejections).toEqual([]);
  });

  it("writes no state for a repo it did not reach", async () => {
    const heavy = Object.fromEntries(REPOS.map((r) => [r, { ...QUIET, issues: 400 }]));
    const p = makePlatform(heavy);
    const { reached } = await p.run(LIGHT, 0);
    const deferred = REPOS.filter((r) => !reached.includes(r));
    expect(deferred.length).toBeGreaterThan(0);
    for (const repo of deferred) {
      for (const key of [repo, `releases:${repo}`, `docs:${repo}`]) {
        expect(p.watermarks.has(key)).toBe(false);
      }
    }
  });

  it("pins the issue watermark before the first deferred issue and holds the ETag", async () => {
    const p = makePlatform({ "acme/r0": { ...QUIET, issues: 70 } });
    await p.run(LIGHT, 0);

    let landed = 0;
    while (p.indexed.has(await vectorId("acme/r0", landed + 1))) landed++;
    expect(landed).toBeGreaterThan(0);
    expect(landed).toBeLessThan(70);
    const wm = p.watermarks.get("acme/r0")!;
    expect(wm.lastPolledAt < at(landed + 1)).toBe(true);
    expect(wm.etag).toBeUndefined();
  });

  it("holds the releases and docs ETag when the run budget cut them short", async () => {
    // 16 issues and 9 releases leave room for part of the docs only.
    const docsCut = makePlatform({ "acme/r0": { ...QUIET, issues: 16, releases: 9, docs: 10 } });
    await docsCut.run(LIGHT, 0);
    expect(docsCut.indexed.has(await docVectorId("acme/r0", "d0.md"))).toBe(true);
    expect(docsCut.indexed.has(await docVectorId("acme/r0", "d9.md"))).toBe(false);
    expect(docsCut.watermarks.get("docs:acme/r0")?.etag).toBeUndefined();

    const releasesCut = makePlatform({ "acme/r0": { ...QUIET, issues: 20, releases: 10 } });
    await releasesCut.run(LIGHT, 0);
    expect(releasesCut.indexed.has(await releaseVectorId("acme/r0", "v0"))).toBe(true);
    expect(releasesCut.indexed.has(await releaseVectorId("acme/r0", "v9"))).toBe(false);
    expect(releasesCut.watermarks.get("releases:acme/r0")?.etag).toBeUndefined();
  });

  it("holds the diff watermark on the commit the run budget split", async () => {
    const p = makePlatform({ "acme/r0": { ...QUIET, commits: [1, 60] } });
    seedDiffWatermarks(p);
    await p.run(DIFFS, 0);
    expect(p.indexed.has(await diffVectorId("acme/r0", "c1", "f0.ts"))).toBe(true);
    expect(p.indexed.has(await diffVectorId("acme/r0", "c1", "f59.ts"))).toBe(false);
    expect(p.watermarks.get("diffs:acme/r0")!.lastPolledAt < at(1)).toBe(true);
  });

  it("counts token requests, even when every read renews the token", async () => {
    const p = makePlatform(WORLD);
    seedDiffWatermarks(p);
    const normal = await p.run(LIGHT, 0);
    expect(normal.tokenRequests).toBe(1);

    const renewing = makePlatform(WORLD);
    seedDiffWatermarks(renewing);
    renewing.setTokenLifetime(60_000);
    for (const cron of [LIGHT, COMMENTS, DIFFS]) {
      const { tokenRequests } = await renewing.run(cron, 0);
      expect(tokenRequests).toBeGreaterThan(5);
    }
    expect(renewing.rejections).toEqual([]);
  });

  it("uses most of the outbound limit when there is work for it", async () => {
    const p = makePlatform(WORLD);
    const { used } = await p.run(LIGHT, 3);
    const usable = INVOCATION_LIMITS.external - INVOCATION_RESERVE.external;
    // Either class may stop the run; here the D1 queries of the embeds do.
    expect(
      used.external >= usable - 2 ||
        used.d1 >= INVOCATION_LIMITS.d1 - INVOCATION_RESERVE.d1 - 2,
    ).toBe(true);
  });
});
