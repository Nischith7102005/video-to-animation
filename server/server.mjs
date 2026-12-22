#!/usr/bin/env node
/**
 * Tiny zero-dependency static server for the app. It only serves files from
 * ./public plus one JSON endpoint describing this computer's hardware.
 *
 *   node server/server.mjs [--port 8080] [--host 127.0.0.1] [--no-open]
 */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const HOST = option('host', process.env.HOST || '127.0.0.1');
const FIRST_PORT = Number(option('port', process.env.PORT || 8080));
const OPEN = !args.includes('--no-open') && !process.env.NO_OPEN;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm',
  '.task': 'application/octet-stream', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

/**
 * Content-Security-Policy: nothing can be sent to any other server.
 * ('unsafe-eval' is needed by the decoder for KTX2-compressed model textures;
 * it does not let any data leave: that is what the *-src 'self' rules prevent.)
 */
function contentSecurityPolicy() {
  // Browsers hash inline scripts after normalising newlines, so do the same
  // (Windows checkouts may use CRLF).
  const html = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8').replace(/\r\n?/g, '\n');
  const importMap = html.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? '';
  const hash = createHash('sha256').update(importMap).digest('base64');
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' 'sha256-${hash}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob: data:",
    "connect-src 'self' blob: data:",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}
const CSP = contentSecurityPolicy();

function run(cmd, cmdArgs) {
  return new Promise((resolve) => {
    execFile(cmd, cmdArgs, { timeout: 5000, windowsHide: true }, (err, out) => resolve(err ? '' : out));
  });
}

async function detectGpus() {
  const nvidia = await run('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']);
  if (nvidia.trim()) {
    return nvidia.trim().split('\n').map((line) => {
      const [name, mem] = line.split(',').map((s) => s.trim());
      return { name, vramMB: Number(mem) || null };
    });
  }
  try {
    if (process.platform === 'win32') {
      const out = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress']);
      const list = [].concat(JSON.parse(out || '[]'));
      // AdapterRAM is a 32-bit field, so anything at/above 4 GB reads as ~4 GB.
      return list.map((g) => ({ name: g.Name, vramMB: g.AdapterRAM ? Math.round(g.AdapterRAM / 1048576) : null }));
    }
    if (process.platform === 'darwin') {
      const out = await run('system_profiler', ['SPDisplaysDataType', '-json']);
      return (JSON.parse(out || '{}').SPDisplaysDataType ?? []).map((g) => ({ name: g.sppci_model ?? g._name, vramMB: null }));
    }
    const out = await run('lspci', []);
    return out.split('\n').filter((l) => /VGA|3D controller|Display controller/.test(l))
      .map((l) => ({ name: l.replace(/^.*?: /, ''), vramMB: null }));
  } catch {
    return [];
  }
}

let systemInfo;
function getSystemInfo() {
  systemInfo ??= detectGpus().then((gpus) => ({
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: os.cpus()[0]?.model?.trim() ?? 'unknown',
    cores: os.cpus().length,
    ramGB: Math.round(os.totalmem() / 2 ** 30 * 10) / 10,
    gpus,
  }));
  return systemInfo;
}

function headers(extra) {
  return {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  };
}

async function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, headers({ Allow: 'GET, HEAD' })).end();
    return;
  }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/api/system') {
    const body = JSON.stringify(await getSystemInfo());
    res.writeHead(200, headers({ 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store' }));
    res.end(req.method === 'HEAD' ? undefined : body);
    return;
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname);
  } catch {
    res.writeHead(400, headers()).end();
    return;
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const file = path.join(PUBLIC, path.normalize(rel));
  let stat;
  try {
    if (!file.startsWith(PUBLIC + path.sep)) throw new Error('outside root');
    stat = statSync(file);
    if (!stat.isFile()) throw new Error('not a file');
  } catch {
    res.writeHead(404, headers({ 'Content-Type': MIME['.txt'] })).end('Not found');
    return;
  }
  const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
  const cache = rel.startsWith('/vendor/') ? 'public, max-age=3600' : 'no-cache';
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers({ ETag: etag, 'Cache-Control': cache })).end();
    return;
  }
  res.writeHead(200, headers({
    'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache,
    ETag: etag,
  }));
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
}

function openBrowser(url) {
  const [cmd, cmdArgs] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* opening the browser is optional */ }
}

function listen(port) {
  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.once('error', (err) => {
    if (err.code === 'EADDRINUSE' && port < FIRST_PORT + 20) listen(port + 1);
    else { console.error(err.message); process.exit(1); }
  });
  server.listen(port, HOST, () => {
    const url = `http://${HOST === '0.0.0.0' || HOST === '127.0.0.1' ? 'localhost' : HOST}:${port}`;
    console.log(`\n  Video-to-Animation is running at  ${url}\n  (everything stays on this computer - press Ctrl+C to stop)\n`);
    if (OPEN) openBrowser(url);
  });
}

listen(FIRST_PORT);
