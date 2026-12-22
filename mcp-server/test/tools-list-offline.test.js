import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOOLS } from "../server/tools.js";

const ENTRY = fileURLToPath(new URL("../server/index.js", import.meta.url));

// Loaded into the bridge process: reports every outgoing connection on stderr.
const WATCH = "data:text/javascript," + encodeURIComponent(`
  import net from "node:net";
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    process.stderr.write("CONNECT\\n");
    return connect.apply(this, args);
  };
`);

test("the shipped bridge answers tools/list without credentials or network", async t => {
  const requests = [];
  const worker = createServer((req, res) => { requests.push(req.url); res.writeHead(503).end(); });
  await new Promise(resolve => worker.listen(0, "127.0.0.1", resolve));
  // An empty home: no saved token or registration.
  const home = await mkdtemp(join(tmpdir(), "rag-tools-list-test-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", WATCH, ENTRY],
    env: { ...process.env, HOME: home, USERPROFILE: home, RAG_WORKER_URL: `http://127.0.0.1:${worker.address().port}` },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", chunk => { stderr += chunk; });
  const client = new Client({ name: "synthetic-client", version: "0.0.0" });
  t.after(async () => {
    await client.close();
    worker.closeAllConnections();
    await new Promise(resolve => worker.close(resolve));
    await rm(home, { recursive: true, force: true });
  });

  await client.connect(transport);
  const { tools } = await client.listTools();
  assert.deepEqual(tools, JSON.parse(JSON.stringify(TOOLS)));
  assert.deepEqual(requests, []);
  assert.doesNotMatch(stderr, /CONNECT|Opening browser/);
  assert.deepEqual(await readdir(home), []);

  // The same watch does see a tool call, which has to reach the Worker.
  const called = await client.callTool({ name: "search", arguments: { query: "synthetic" } });
  assert.equal(called.isError, true);
  assert.ok(requests.length > 0);
  assert.match(stderr, /CONNECT/);
});
