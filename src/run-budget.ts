/**
 * Subrequest budget of one cron invocation, shared by every repository and
 * surface the invocation walks (issue #311).
 *
 * The run stops before a limit and defers the rest to the next run: each unit of
 * work (an issue, a page, a commit, ...) starts only if its worst-case cost still
 * `fits`, and what it actually spends is counted where it is spent — `fetch` for
 * outbound requests, `meter` / `meterStore` for bindings. Deferred work keeps its
 * watermark, ETag or cursor; that part belongs to the callers in `./poller.ts`.
 */

import type { Env } from "./types.js";

/**
 * Limits of one Worker invocation. This is the only place to change them for
 * another plan (Workers Paid: 10,000 / 10,000 / 1,000 by default).
 *
 * - `external` (Free 50): outbound requests, each redirect hop included.
 *   developers.cloudflare.com/workers/platform/limits/#subrequests
 * - `internal` (Free 1,000): Cloudflare services — Durable Object, Vectorize, D1.
 *   Same page.
 * - `d1` (Free 50): D1 queries, one per `batch()`. They count in `internal` too.
 *   developers.cloudflare.com/d1/platform/limits/
 *
 * Workers AI counts as `external` here. The docs do not name its class; eight
 * production runs do (2026-08-15 and 2026-11-30): every rejection came at exactly
 * the 51st of outbound requests plus Workers AI calls, while Durable Object,
 * Vectorize and D1 calls went on succeeding after it.
 *
 * The `d1` figure is the documented one and was not seen enforced: a run made 62
 * queries with no rejection. It is kept because a rejected FTS5 write is logged
 * and not retried on the issue, release, comment and diff surfaces.
 */
export const INVOCATION_LIMITS: Readonly<Limits> = { external: 50, internal: 1000, d1: 50 };

/** Kept unspent for what a unit's cost cannot foresee: a redirect hop, an App
 *  token renewed mid-run, and the state writes that close a pass. */
export const INVOCATION_RESERVE: Readonly<Limits> = { external: 3, internal: 20, d1: 2 };

interface Limits {
  external: number;
  internal: number;
  d1: number;
}

/** Cost of one unit of work. `d1` is added to `internal` automatically. */
export type Cost = Partial<Limits>;

/** The slice of `fetch` the GitHub readers use. */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Recognise Cloudflare's subrequest-exhaustion error.
 *
 * Workers surfaces it as a plain `Error`, and the text after these words is not
 * contractual. It is terminal for the invocation: later requests of the same
 * class are rejected too.
 */
export function isSubrequestExhaustion(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.includes("Too many subrequests");
}

export class RunBudget {
  readonly spent: Limits = { external: 0, internal: 0, d1: 0 };
  /** The platform rejected a request although this accounting had room. Nothing
   *  fits any more. */
  exhausted = false;

  constructor(
    private readonly limits: Readonly<Limits> = INVOCATION_LIMITS,
    private readonly reserve: Readonly<Limits> = INVOCATION_RESERVE,
  ) {}

  /** What new work may still spend of one class. */
  remaining(kind: keyof Limits): number {
    if (this.exhausted) return 0;
    return Math.max(0, this.limits[kind] - this.reserve[kind] - this.spent[kind]);
  }

  fits(cost: Cost): boolean {
    const { external = 0, internal = 0, d1 = 0 } = cost;
    return (
      !this.exhausted &&
      external <= this.remaining("external") &&
      internal + d1 <= this.remaining("internal") &&
      d1 <= this.remaining("d1")
    );
  }

  spend(cost: Cost): void {
    const { external = 0, internal = 0, d1 = 0 } = cost;
    this.spent.external += external;
    this.spent.internal += internal + d1;
    this.spent.d1 += d1;
  }

  /** Counted subrequests of both classes. */
  get total(): number {
    return this.spent.external + this.spent.internal;
  }

  toString(): string {
    return (["external", "internal", "d1"] as const)
      .map((kind) => `${kind} ${this.spent[kind]}/${this.limits[kind]}`)
      .join(", ");
  }

  /** Counted global `fetch`. A redirected response counts one hop more; a longer
   *  chain is left to the reserve. */
  readonly fetch: Fetcher = async (input, init) => {
    this.spend({ external: 1 });
    const response = await this.observe(() => fetch(input, init));
    if (response.redirected) this.spend({ external: 1 });
    return response;
  };

  /** `env` whose Workers AI, Vectorize and D1 calls are counted. */
  meter(env: Env): Env {
    return {
      ...env,
      AI: env.AI && this.meterMethods(env.AI, { external: 1 }),
      VECTORIZE: env.VECTORIZE && this.meterMethods(env.VECTORIZE, { internal: 1 }),
      DB_FTS: env.DB_FTS && this.meterD1(env.DB_FTS),
    };
  }

  /** Durable Object stub whose requests are counted. */
  meterStore(stub: DurableObjectStub): DurableObjectStub {
    return {
      fetch: (request: Request) => {
        this.spend({ internal: 1 });
        return stub.fetch(request);
      },
    } as unknown as DurableObjectStub;
  }

  private async observe<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (err) {
      if (isSubrequestExhaustion(err)) this.exhausted = true;
      throw err;
    }
  }

  private meterMethods<T extends object>(binding: T, cost: Cost): T {
    return new Proxy(binding, {
      get: (target, key) => {
        const member: unknown = Reflect.get(target, key, target);
        if (typeof member !== "function") return member;
        return (...args: unknown[]) => {
          this.spend(cost);
          return this.observe(async () => member.apply(target, args));
        };
      },
    });
  }

  private meterD1(db: D1Database): D1Database {
    const native = new WeakMap<object, D1PreparedStatement>();
    const meterStatement = (statement: D1PreparedStatement): D1PreparedStatement => {
      const metered = new Proxy(statement, {
        get: (target, key) => {
          const member: unknown = Reflect.get(target, key, target);
          if (typeof member !== "function") return member;
          return (...args: unknown[]) => {
            if (key === "bind") return meterStatement(member.apply(target, args));
            this.spend({ d1: 1 });
            return member.apply(target, args);
          };
        },
      });
      native.set(metered, statement);
      return metered;
    };
    return {
      prepare: (query: string) => meterStatement(db.prepare(query)),
      batch: (statements: D1PreparedStatement[]) => {
        this.spend({ d1: 1 });
        return db.batch(statements.map((s) => native.get(s) ?? s));
      },
    } as unknown as D1Database;
  }
}
