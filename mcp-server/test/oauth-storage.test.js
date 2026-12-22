import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOAuthProvider, OAuthPendingError } from "../server/oauth.js";

const TOKENS = "oauth-tokens.json";
const CLIENT = "oauth-client.json";

/**
 * A provider over a temporary directory, with the file calls it makes there
 * observed. `onRename` runs before each rename and may throw in its place.
 */
async function harness(t, onRename = () => {}) {
  const tokenDir = await fs.mkdtemp(join(tmpdir(), "rag-oauth-storage-test-"));
  const original = { writeFile: fs.writeFile, rename: fs.rename };
  const written = [];
  fs.writeFile = async (path, ...rest) => {
    written.push(String(path));
    return original.writeFile(path, ...rest);
  };
  fs.rename = async (from, to) => {
    await onRename(String(from), String(to));
    return original.rename(from, to);
  };
  syncBuiltinESMExports();
  const servers = [];
  t.after(async () => {
    Object.assign(fs, original);
    syncBuiltinESMExports();
    for (const server of servers) {
      server.emit("error", new Error("test cleanup"));
      server.closeAllConnections();
      server.close();
    }
    await fs.rm(tokenDir, { recursive: true, force: true });
  });
  const provider = createOAuthProvider({
    workerUrl: "https://oauth.test", tokenDir,
    initialWaitMs: 5, pendingWaitMs: 5, callbackTimeoutMs: 2000,
    createCallbackServer: () => {
      const server = createServer(); servers.push(server); return server;
    },
    openBrowser: () => {},
    fetch: async (url, init) => {
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return Response.json({
          issuer: "https://oauth.test",
          authorization_endpoint: "https://oauth.test/authorize",
          token_endpoint: "https://oauth.test/token",
          registration_endpoint: "https://oauth.test/register",
        });
      }
      if (url === "https://oauth.test/register") {
        return Response.json({ client_id: "synthetic-new-client", redirect_uris: JSON.parse(init.body).redirect_uris });
      }
      assert.equal(url, "https://oauth.test/token");
      return Response.json({ access_token: "synthetic-new", refresh_token: "synthetic-refresh-2", expires_in: 3600 });
    },
  });
  const seed = (name, data) => original.writeFile(join(tokenDir, name), JSON.stringify(data));
  const read = async name => JSON.parse(await fs.readFile(join(tokenDir, name), "utf8"));
  return { provider, tokenDir, written, seed, read };
}

const EXPIRED = { access_token: "synthetic-old", refresh_token: "synthetic-refresh-1", client_id: "synthetic-client", expires_at: 1 };
const STALE_CLIENT = { client_id: "synthetic-old-client", redirect_uris: ["http://127.0.0.1:1/callback"] };

const cases = [
  { name: "the token file", file: TOKENS, old: EXPIRED, save: h => h.provider.token(),
    isNew: data => assert.equal(data.access_token, "synthetic-new") },
  { name: "the registration file", file: CLIENT, old: STALE_CLIENT,
    save: h => assert.rejects(h.provider.token(), OAuthPendingError),
    isNew: data => assert.equal(data.client_id, "synthetic-new-client") },
];

for (const { name, file, old, save, isNew } of cases) {
  test(`${name} is replaced by a finished file in one step`, async t => {
    const seen = [];
    const h = await harness(t, async (from, to) => {
      // At the moment of the switch: the new file is whole, and readers still get the old one.
      seen.push({ to, next: JSON.parse(await fs.readFile(from, "utf8")), current: JSON.parse(await fs.readFile(to, "utf8")) });
    });
    await h.seed(file, old);
    await save(h);

    assert.equal(seen.length, 1);
    assert.equal(seen[0].to, join(h.tokenDir, file));
    isNew(seen[0].next);
    assert.deepEqual(seen[0].current, old);
    assert.ok(h.written.length > 0);
    assert.ok(!h.written.includes(join(h.tokenDir, file)), "the shared file is never written in place");
    assert.deepEqual(await h.read(file), seen[0].next);
    assert.deepEqual(await fs.readdir(h.tokenDir), [file]);
  });

  test(`${name} keeps its content when the replacement fails`, async t => {
    let attempts = 0;
    const h = await harness(t, () => { attempts++; throw new Error("synthetic rename failure"); });
    await h.seed(file, old);
    await h.provider.token().catch(() => {});

    assert.ok(attempts > 0);
    assert.deepEqual(await h.read(file), old);
    assert.deepEqual(await fs.readdir(h.tokenDir), [file]);
  });
}
