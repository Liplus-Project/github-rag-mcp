import { describe, expect, it } from "vitest";
import {
  BROWSER_COOKIE,
  bindingOf,
  describeRedirect,
  escapeHtml,
  readBrowserCookie,
  signToken,
  verifyToken,
  type TokenPayload,
} from "./consent.js";

const SECRET = "synthetic-secret";

async function payload(overrides: Partial<TokenPayload> = {}): Promise<TokenPayload> {
  return {
    k: "consent",
    b: await bindingOf("cookie-a"),
    e: Math.floor(Date.now() / 1000) + 600,
    r: {
      responseType: "code",
      clientId: "client",
      redirectUri: "http://127.0.0.1:1/callback",
      scope: [],
      state: "s",
    },
    ...overrides,
  };
}

describe("describeRedirect", () => {
  it.each([
    ["http://127.0.0.1:53412/callback", "127.0.0.1:53412", "loopback"],
    ["http://127.8.9.10/callback", "127.8.9.10", "loopback"],
    ["http://localhost:8080/callback", "localhost:8080", "loopback"],
    ["http://app.localhost/callback", "app.localhost", "loopback"],
    ["http://[::1]:9/callback", "[::1]:9", "loopback"],
    ["https://attacker.example/cb", "attacker.example", "web"],
    ["http://127.0.0.1.attacker.example/cb", "127.0.0.1.attacker.example", "web"],
    ["cursor://anysphere.cursor-retrieval/oauth/callback", "anysphere.cursor-retrieval", "app"],
    ["com.example.app:/callback", "com.example.app", "app"],
  ])("%s -> %s (%s)", (uri, host, kind) => {
    expect(describeRedirect(uri)).toEqual({ host, kind });
  });
});

describe("escapeHtml", () => {
  it("escapes every character that can leave text or an attribute value", () => {
    expect(escapeHtml(`<a href="x" title='y'>&</a>`)).toBe(
      "&#60;a href=&#34;x&#34; title=&#39;y&#39;&#62;&#38;&#60;/a&#62;",
    );
  });
});

describe("readBrowserCookie", () => {
  it("reads only this Worker's cookie among others", () => {
    const request = new Request("https://rag.example.com/", {
      headers: { Cookie: `other=1; ${BROWSER_COOKIE}=abc; ${BROWSER_COOKIE}x=def` },
    });
    expect(readBrowserCookie(request)).toBe("abc");
    expect(readBrowserCookie(new Request("https://rag.example.com/"))).toBeNull();
  });
});

describe("signed tokens", () => {
  it("round-trips for the same secret, kind and browser", async () => {
    const original = await payload();
    const token = await signToken(SECRET, original);
    expect(await verifyToken(SECRET, token, "consent", "cookie-a")).toEqual(original);
  });

  it("refuses another secret, kind, browser, expiry or a missing input", async () => {
    const token = await signToken(SECRET, await payload());
    expect(await verifyToken("other-secret", token, "consent", "cookie-a")).toBeNull();
    expect(await verifyToken(SECRET, token, "github", "cookie-a")).toBeNull();
    expect(await verifyToken(SECRET, token, "consent", "cookie-b")).toBeNull();
    expect(await verifyToken(SECRET, token, "consent", null)).toBeNull();
    expect(await verifyToken(SECRET, null, "consent", "cookie-a")).toBeNull();
    expect(await verifyToken(SECRET, token, "consent", "cookie-a", Date.now() + 601_000)).toBeNull();
  });

  it("refuses malformed tokens without throwing", async () => {
    for (const token of ["", "v1", "v1.a.b", "v2.a.b", "v1.!!!.???", "a.b.c.d"]) {
      expect(await verifyToken(SECRET, token, "consent", "cookie-a")).toBeNull();
    }
  });

  it("will not sign with an empty secret", async () => {
    await expect(signToken("", await payload())).rejects.toThrow();
  });

  it("carries a non-ASCII client name intact", async () => {
    const original = await payload({ n: "クライアント" });
    const token = await signToken(SECRET, original);
    expect((await verifyToken(SECRET, token, "consent", "cookie-a"))?.n).toBe("クライアント");
  });
});
