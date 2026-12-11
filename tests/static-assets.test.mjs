import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { createStaticServer, negotiateEncoding } from "../lib/static-assets.mjs";

function request(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on("error", reject);
  });
}

async function withServer(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tau-static-"));
  const big = "export const value = 1;\n".repeat(400);
  fs.writeFileSync(path.join(root, "app.js"), big);
  fs.writeFileSync(path.join(root, "tiny.js"), "1;");
  fs.writeFileSync(path.join(root, "logo.png"), Buffer.alloc(4096, 7));
  fs.writeFileSync(path.join(os.tmpdir(), "tau-static-secret.txt"), "secret");
  const statics = createStaticServer({ root });
  const server = http.createServer(async (req, res) => {
    const handled = await statics.serve(req, res, req.url.split("?")[0]);
    if (!handled) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(server.address().port, { root, big });
  } finally {
    // Windows keeps a directory busy until its open handles are released.
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

test("negotiateEncoding prefers brotli and honours q=0", () => {
  assert.equal(negotiateEncoding("gzip, deflate, br"), "br");
  assert.equal(negotiateEncoding("gzip"), "gzip");
  assert.equal(negotiateEncoding("br;q=0, gzip"), "gzip");
  assert.equal(negotiateEncoding(""), null);
  assert.equal(negotiateEncoding(undefined), null);
});

test("text assets are compressed and decode to the original bytes", async () => {
  await withServer(async (port, { big }) => {
    const br = await request(port, "/app.js", { "Accept-Encoding": "br, gzip" });
    assert.equal(br.status, 200);
    assert.equal(br.headers["content-encoding"], "br");
    assert.equal(br.headers.vary, "Accept-Encoding");
    assert.equal(zlib.brotliDecompressSync(br.body).toString(), big);
    assert.ok(br.body.length < big.length / 5);

    const gz = await request(port, "/app.js", { "Accept-Encoding": "gzip" });
    assert.equal(gz.headers["content-encoding"], "gzip");
    assert.equal(zlib.gunzipSync(gz.body).toString(), big);

    const plain = await request(port, "/app.js");
    assert.equal(plain.headers["content-encoding"], undefined);
    assert.equal(plain.body.toString(), big);
  });
});

test("small and binary files are sent as-is", async () => {
  await withServer(async (port) => {
    const tiny = await request(port, "/tiny.js", { "Accept-Encoding": "br" });
    assert.equal(tiny.headers["content-encoding"], undefined);
    assert.equal(tiny.body.toString(), "1;");
    const png = await request(port, "/logo.png", { "Accept-Encoding": "br" });
    assert.equal(png.headers["content-encoding"], undefined);
    assert.equal(png.body.length, 4096);
  });
});

test("ETag revalidation answers 304 per encoding", async () => {
  await withServer(async (port) => {
    const first = await request(port, "/app.js", { "Accept-Encoding": "br" });
    const again = await request(port, "/app.js", { "Accept-Encoding": "br", "If-None-Match": first.headers.etag });
    assert.equal(again.status, 304);
    assert.equal(again.body.length, 0);
    const other = await request(port, "/app.js", { "Accept-Encoding": "gzip", "If-None-Match": first.headers.etag });
    assert.equal(other.status, 200);
  });
});

test("a changed file is recompressed, not served from a stale cache", async () => {
  await withServer(async (port, { root }) => {
    await request(port, "/app.js", { "Accept-Encoding": "br" });
    const next = "export const value = 2;\n".repeat(500);
    fs.writeFileSync(path.join(root, "app.js"), next);
    const res = await request(port, "/app.js", { "Accept-Encoding": "br" });
    assert.equal(zlib.brotliDecompressSync(res.body).toString(), next);
  });
});

test("paths outside the root are refused", async () => {
  await withServer(async (port) => {
    const res = await request(port, "/..%2ftau-static-secret.txt");
    assert.equal(res.status, 403);
    const missing = await request(port, "/nope.js");
    assert.equal(missing.status, 404);
  });
});
