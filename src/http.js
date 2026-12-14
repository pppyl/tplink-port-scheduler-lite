import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

export function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
  return true;
}

export async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > 1024 * 1024) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    throw new Error();
  } catch {
    throw new Error('请求体必须是 JSON 对象');
  }
}

async function serveStatic(res, pathname) {
  const file = path.resolve(PUBLIC_DIR, pathname === '/' ? 'index.html' : '.' + pathname);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const contents = await fs.readFile(file);
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(contents);
  } catch (err) {
    if (['ENOENT', 'EISDIR', 'ENOTDIR', 'EPERM'].includes(err.code)) {
      res.writeHead(404).end('Not Found');
      return;
    }
    throw err;
  }
}

export function createRequestHandler(routes, services) {
  return async (req, res) => {
    try {
      const { pathname, searchParams } = new URL(req.url || '/', 'http://localhost');
      if (!pathname.startsWith('/api/')) {
        await serveStatic(res, pathname);
        return;
      }
      const context = { req, res, pathname, searchParams, method: req.method.toUpperCase() };
      for (const route of routes) {
        if (await route(context, services)) return;
      }
      sendJson(res, 404, { error: `未知接口: ${req.method} ${pathname}` });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        sendJson(res, err.statusCode || 400, {
          error: err.message || '请求处理失败',
          log: err.log || undefined,
        });
      }
    }
  };
}
