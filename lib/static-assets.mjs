// Static file serving shared by the Pi extension and the standalone hub.
//
// Text assets are compressed once (Brotli or gzip, whichever the client
// accepts) and kept in memory keyed by size + mtime, so repeat loads cost a
// Map lookup instead of a disk read plus compression. Everything keeps a weak
// ETag so unchanged files answer 304.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webmanifest": "application/manifest+json",
};

const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".json", ".map", ".txt", ".svg", ".webmanifest"]);
const MIN_COMPRESS_BYTES = 1024;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

/** Pick the best encoding this client accepts. Brotli wins when available. */
export function negotiateEncoding(header) {
  const accepted = String(header || "").toLowerCase();
  const allows = (name) => {
    const match = new RegExp(`(?:^|,)\\s*${name}\\s*(?:;\\s*q=([0-9.]+))?\\s*(?:,|$)`).exec(accepted);
    return !!match && (match[1] === undefined || Number(match[1]) > 0);
  };
  if (allows("br")) return "br";
  if (allows("gzip")) return "gzip";
  return null;
}

function compress(buffer, encoding) {
  return new Promise((resolve, reject) => {
    const done = (error, result) => (error ? reject(error) : resolve(result));
    if (encoding === "br") {
      zlib.brotliCompress(buffer, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 9,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buffer.length,
        },
      }, done);
    } else {
      zlib.gzip(buffer, { level: 9 }, done);
    }
  });
}

/**
 * @param {{ root: string, cacheControl?: (filePath: string, ext: string) => string }} options
 */
export function createStaticServer({ root, cacheControl }) {
  const staticRoot = path.resolve(root);
  const rootPrefix = staticRoot.endsWith(path.sep) ? staticRoot : `${staticRoot}${path.sep}`;
  /** @type {Map<string, { size: number, mtimeMs: number, body: Buffer }>} */
  const cache = new Map();
  /** @type {Map<string, Promise<Buffer>>} */
  const pending = new Map();
  let cacheBytes = 0;

  function resolvePath(urlPath) {
    let decoded;
    try { decoded = decodeURIComponent(urlPath); } catch { return null; }
    if (decoded.includes("\0")) return null;
    const candidate = path.resolve(staticRoot, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
    return candidate === staticRoot || candidate.startsWith(rootPrefix) ? candidate : null;
  }

  function defaultCacheControl(filePath, ext) {
    const immutable = ext === ".woff2" || ext === ".woff" || filePath.includes(`${path.sep}vendor${path.sep}`);
    // App code changes together with the server. HTML and JS revalidate on
    // every load so a stale bundle never talks to a newer protocol.
    if (ext === ".html" || ext === ".js" || ext === ".mjs") return "no-cache";
    return immutable ? "public, max-age=604800, immutable" : "public, max-age=300";
  }

  async function encodedBody(filePath, stats, encoding) {
    const key = `${encoding}:${filePath}`;
    const hit = cache.get(key);
    if (hit && hit.size === stats.size && hit.mtimeMs === stats.mtimeMs) return hit.body;
    const pendingKey = `${key}:${stats.size}:${stats.mtimeMs}`;
    let job = pending.get(pendingKey);
    if (!job) {
      job = fs.promises.readFile(filePath)
        .then((raw) => compress(raw, encoding))
        .then((body) => {
          const previous = cache.get(key);
          if (previous) cacheBytes -= previous.body.length;
          if (cacheBytes + body.length > MAX_CACHE_BYTES) {
            cache.clear();
            cacheBytes = 0;
          }
          cache.set(key, { size: stats.size, mtimeMs: stats.mtimeMs, body });
          cacheBytes += body.length;
          return body;
        })
        .finally(() => pending.delete(pendingKey));
      pending.set(pendingKey, job);
    }
    return job;
  }

  /**
   * Serve `urlPath` from the static root.
   * @returns {Promise<boolean>} false when the path is not a file under root
   * (the caller decides how to answer); true when a response was written.
   */
  async function serve(req, res, urlPath) {
    const filePath = resolvePath(urlPath);
    if (!filePath) {
      res.writeHead(403).end("Forbidden");
      return true;
    }
    let stats;
    try {
      stats = await fs.promises.stat(filePath);
    } catch {
      return false;
    }
    if (!stats.isFile()) return false;

    const ext = path.extname(filePath).toLowerCase();
    const encoding = COMPRESSIBLE.has(ext) && stats.size >= MIN_COMPRESS_BYTES
      ? negotiateEncoding(req.headers["accept-encoding"])
      : null;
    const etag = `W/"${stats.size}-${stats.mtimeMs.toFixed(0)}${encoding ? `-${encoding}` : ""}"`;
    const headers = {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": (cacheControl || defaultCacheControl)(filePath, ext),
      ETag: etag,
    };
    if (COMPRESSIBLE.has(ext)) headers.Vary = "Accept-Encoding";

    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, headers).end();
      return true;
    }

    if (encoding) {
      let body;
      try {
        body = await encodedBody(filePath, stats, encoding);
      } catch {
        body = null;
      }
      if (body) {
        headers["Content-Encoding"] = encoding;
        headers["Content-Length"] = body.length;
        res.writeHead(200, headers);
        res.end(req.method === "HEAD" ? undefined : body);
        return true;
      }
      // Compression failed: fall through to the plain stream with a
      // matching (unencoded) validator.
      headers.ETag = `W/"${stats.size}-${stats.mtimeMs.toFixed(0)}"`;
    }

    if (req.method === "HEAD") {
      headers["Content-Length"] = stats.size;
      res.writeHead(200, headers);
      res.end();
      return true;
    }
    // Ordinary assets are small: send them from one read so no file handle
    // outlives the response. Only unusually large files are streamed.
    if (stats.size <= MAX_BUFFERED_BYTES) {
      let body;
      try {
        body = await fs.promises.readFile(filePath);
      } catch {
        return false;
      }
      headers["Content-Length"] = body.length;
      res.writeHead(200, headers);
      res.end(body);
      return true;
    }
    headers["Content-Length"] = stats.size;
    res.writeHead(200, headers);
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
    return true;
  }

  return { serve, resolvePath, root: staticRoot };
}
