import { afterEach, describe, it, expect, vi } from "vitest";
import { decodeScanCursor, runScan, type ScanParams } from "./scan.js";

const params: ScanParams = { repo: "o/r", topK: 3, sort: "updated_desc", type: "issue" };
const issue = {
  repo: "o/r", number: 1, type: "pull_request", title: "PR", state: "open",
  labels: [], assignees: [], milestone: "", updatedAt: "2026-08-01", createdAt: "2026-08-01",
};

function fakeStore(probe: () => Promise<Response>, records: unknown[] = [], sourceFailure = false) {
  const calls: string[] = [];
  return {
    calls,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (url.pathname === "/scan-repo-exists") {
        expect([...url.searchParams.keys()]).toEqual(["repo"]);
        expect(url.searchParams.get("repo")).toBe("o/r");
        return probe();
      }
      return sourceFailure ? new Response("failed", { status: 503 }) : Response.json(records);
    },
  };
}

describe("scan repo probe boundaries", () => {
  it.each([
    ["type", { type: "issue" }],
    ["state", { type: "pull_request", state: "closed" }],
    ["labels", { type: "pull_request", labels: ["missing"] }],
  ])("skips probe when raw candidates are removed by %s", async (_name, filters) => {
    const store = fakeStore(async () => { throw new Error("unexpected probe"); }, [issue]);
    const out = await runScan(store, { ...params, ...filters } as ScanParams);
    expect(out.rows).toEqual([]);
    expect(out.filtersUnmatched).toEqual([]);
    expect(store.calls).toEqual(["/recent"]);
  });

  it("skips probe without repo and when candidates exist", async () => {
    for (const input of [{ ...params, repo: undefined }, { ...params, type: "pull_request" as const }]) {
      const store = fakeStore(async () => { throw new Error("unexpected probe"); }, [issue]);
      const out = await runScan(store, input);
      expect(out.filtersUnmatched).toEqual([]);
      expect(store.calls).toEqual(["/recent"]);
    }
  });

  it("does not probe incomplete candidate reads", async () => {
    const store = fakeStore(async () => Response.json({ exists: false }), [], true);
    const out = await runScan(store, params);
    expect(out.incomplete).toBe(true);
    expect(out.filtersUnmatched).toEqual([]);
    expect(store.calls).toEqual(["/recent"]);
  });

  it.each([
    ["HTTP error", async () => new Response("error", { status: 500 })],
    ["transport error", async () => { throw new Error("offline"); }],
    ["invalid JSON", async () => new Response("not JSON")],
    ["missing boolean", async () => Response.json({})],
    ["wrong boolean type", async () => Response.json({ exists: 0 })],
    ["null", async () => Response.json(null)],
    ["present", async () => Response.json({ exists: true })],
  ])("does not claim absence for %s", async (_name, probe) => {
    const store = fakeStore(probe);
    expect((await runScan(store, params)).filtersUnmatched).toEqual([]);
    expect(store.calls).toEqual(["/recent", "/scan-repo-exists"]);
  });

  it("reports only an explicit successful absence result", async () => {
    const store = fakeStore(async () => Response.json({ exists: false }));
    expect((await runScan(store, params)).filtersUnmatched).toEqual(["repo"]);
  });
});

describe("scan cursor", () => {
  afterEach(() => { vi.useRealTimers(); });

  const windowStore = (records: unknown[]) => {
    const sent: URLSearchParams[] = [];
    return {
      sent,
      async fetch(request: Request): Promise<Response> {
        sent.push(new URL(request.url).searchParams);
        return Response.json(records);
      },
    };
  };
  const input: ScanParams = { repo: "o/r", topK: 1, sort: "updated_desc", type: "issue" };
  const five = [5, 4, 3, 2, 1].map((number) => ({ ...issue, type: "issue", number }));

  it("keeps the first page's default since on later pages", async () => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-08-02T00:00:00Z");
    const store = windowStore(five);
    const first = await runScan(store, input);
    vi.setSystemTime("2026-08-03T00:00:00Z");
    const second = await runScan(store, { ...input, cursor: decodeScanCursor(first.nextCursor!)! });
    expect(store.sent.map((p) => p.get("since"))).toEqual(["2026-07-26T00:00:00.000Z", "2026-07-26T00:00:00.000Z"]);
    expect(second.since).toBe(first.since);
    // A since the caller names stays the one that applies.
    const named = await runScan(store, { ...input, since: "2026-07-30T00:00:00Z", cursor: decodeScanCursor(first.nextCursor!)! });
    expect(named.since).toBe("2026-07-30T00:00:00.000Z");
  });

  it("passes a bound on as it is when it is no date or leaves four-digit years", async () => {
    const store = windowStore([]);
    for (const bound of ["not a date", "9999-12-31T23:59:59-05:00"]) {
      const out = await runScan(store, { ...input, repo: undefined, since: bound, until: bound });
      expect([out.since, out.until]).toEqual([bound, bound]);
      expect(["since", "until"].map((name) => store.sent.at(-1)!.get(name))).toEqual([bound, bound]);
    }
  });

  const encode = (value: unknown) => btoa(JSON.stringify(value));
  const good = [1, "2026-08-01", "2026-08-01", "recent", ["o/r", 1]];
  const swap = (index: number, value: unknown) => good.map((part, i) => (i === index ? value : part));

  it("reads a well-formed cursor", () => {
    expect(decodeScanCursor(encode(good))).toEqual({ since: "2026-08-01", position: { time: "2026-08-01", surface: 0, key: ["o/r", 1] } });
  });

  it.each([
    ["empty text", ""],
    ["a time", "2026-08-01T00:00:00Z"],
    ["a cut cursor", encode(good).slice(0, -8)],
    ["bytes that are not UTF-8", btoa('[1,"\xff","t","recent",["o/r",1]]')],
    ["a value that is no list", encode({ since: "2026-08-01" })],
    ["another length", encode([...good, 1])],
    ["another version", encode(swap(0, 2))],
    ["a since that is no text", encode(swap(1, 1))],
    ["a time that is no text", encode(swap(2, null))],
    ["an unknown surface", encode(swap(3, "issues"))],
    ["a key that is no list", encode(swap(4, "o/r"))],
    ["a key that is too short", encode(swap(4, ["o/r"]))],
    ["a key that is too long", encode(swap(4, ["o/r", 1, 2]))],
    ["a key of another type", encode(swap(4, ["o/r", "1"]))],
    ["a number that is no id", encode(swap(4, ["o/r", 1.5]))],
  ])("does not read %s", (_name, text) => {
    expect(decodeScanCursor(text)).toBeNull();
  });
});
