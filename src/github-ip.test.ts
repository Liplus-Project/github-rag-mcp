/**
 * Sender address matching of webhook ingestion R-1 (docs/requirements/webhook-ingestion.md).
 * The module caches the ranges it fetched, so each test loads a fresh copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Loads the check with GitHub's meta API answering `hooks`, or failing when it is null. */
async function checker(hooks: string[] | null) {
  vi.stubGlobal("fetch", async () => (hooks ? Response.json({ hooks }) : new Response("down", { status: 503 })));
  const { isGitHubWebhookIP } = await import("./github-ip.js");
  return (ip: string) =>
    isGitHubWebhookIP(new Request("https://rag.example.com/webhooks/github", { headers: { "CF-Connecting-IP": ip } }));
}

const LISTED = ["192.0.2.10/32", "2001:db8::a:0:0:1/128", "2001:db8:8::/45", "::1/128"];

describe("GitHub webhook sender check", () => {
  it.each([
    "192.0.2.10",
    "::ffff:192.0.2.10",
    "::FFFF:c000:20a",
    "0:0:0:0:0:ffff:192.0.2.10",
    "2001:db8::a:0:0:1",
    "2001:db8:0:0:a::1",
    "2001:0DB8:0000:0000:000A:0000:0000:0001",
    "2001:db8::a:0:0.0.0.1",
    "2001:db8:8::",
    "2001:db8:f:ffff:ffff:ffff:ffff:ffff",
    "::1",
  ])("reads %s as the listed address", async (ip) => {
    expect(await (await checker(LISTED))(ip)).toBe(true);
  });

  it.each([
    "192.0.2.9",
    "192.0.2.11",
    "::ffff:192.0.2.11",
    "2001:db8::a:0:0:2",
    "2001:db8::a:0:1",
    "2001:db8:7:ffff:ffff:ffff:ffff:ffff",
    "2001:db8:10::",
    "::",
  ])("rejects %s, next to a listed address or range", async (ip) => {
    expect(await (await checker(LISTED))(ip)).toBe(false);
  });

  it.each([
    "",
    "unknown",
    "192.0.2",
    "192.0.2.",
    "192.0.2.256",
    "192.0.2.0x0a",
    "192.0.2.010",
    "192.0.2.10.1",
    "192.0.2.10, 192.0.2.10",
    ":",
    ":::",
    "1:2:3:4:5:6:7",
    "1:2:3:4:5:6:7:8:9",
    "1:2:3:4::5:6:7:8",
    "1::2::3",
    ":1:2:3:4:5:6:7",
    "::12345",
    "::g",
    "::1%eth0",
    "[::1]",
    "::1/128",
    "::ffff:192.0.2.256",
    "::192.0.2.10:1",
  ])("rejects %j, which is not an address", async (ip) => {
    expect(await (await checker(["0.0.0.0/0", "::/0"]))(ip)).toBe(false);
  });

  it("matches an address only against ranges of its own family", async () => {
    const v4Only = await checker(["0.0.0.0/0"]);
    expect(await v4Only("192.0.2.10")).toBe(true);
    expect(await v4Only("::ffff:192.0.2.10")).toBe(true);
    expect(await v4Only("::192.0.2.10")).toBe(false);

    vi.resetModules();
    const v6Only = await checker(["::/0"]);
    expect(await v6Only("::192.0.2.10")).toBe(true);
    expect(await v6Only("192.0.2.10")).toBe(false);
    expect(await v6Only("::ffff:192.0.2.10")).toBe(false);
  });

  it("skips an unreadable range and still matches the others", async () => {
    const check = await checker(["nonsense", "192.0.2.10", "192.0.2.10/", "192.0.2.10/33", "192.0.2.10/32/1", "2001:db8::/129", "198.51.100.0/24"]);
    expect(await check("198.51.100.1")).toBe(true);
    expect(await check("192.0.2.10")).toBe(false);
    expect(await check("2001:db8::")).toBe(false);
  });

  it("falls back to the built-in ranges when GitHub's are unavailable", async () => {
    const check = await checker(null);
    for (const ip of [
      "9.234.98.160",
      "9.234.98.175",
      "9.234.98.176",
      "9.234.98.191",
      "9.234.106.48",
      "9.234.106.63",
      "140.82.112.1",
      "2a0a:a440::1",
      "2a0a:a447:ffff::1",
      "2606:50c0::1",
      "2606:50c0:ffff::1",
    ]) {
      expect(await check(ip), ip).toBe(true);
    }
    for (const ip of [
      "9.234.98.159",
      "9.234.98.192",
      "9.234.106.47",
      "9.234.106.64",
      "192.0.2.10",
      "2a0a:a43f::1",
      "2a0a:a448::1",
      "2606:50bf::1",
      "2606:50c1::1",
    ]) {
      expect(await check(ip), ip).toBe(false);
    }
  });
});
