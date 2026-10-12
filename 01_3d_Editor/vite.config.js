// Vite dev server, local only (127.0.0.1), plus a tiny file API so the editor can
// open and save assembly YAML files in ../00_Build_Files without a file picker:
//   GET  /api/files              -> [{name, mtime}]
//   GET  /api/file?name=x.yaml   -> file text
//   POST /api/file?name=x.yaml   -> write body (previous version kept in .backups/)

import { defineConfig } from 'vite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILD_DIR = path.resolve(HERE, '../00_Build_Files');
const BACKUP_DIR = path.resolve(HERE, '.backups');

/** "biped.yaml" -> absolute path in 00_Build_Files, or null if the name isn't allowed. */
function safePath(name) {
  if (!name || !/^[\w\- .]+\.ya?ml$/.test(name) || name.includes('..')) return null;
  const p = path.join(BUILD_DIR, name);
  return path.dirname(p) === BUILD_DIR ? p : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; if (body.length > 5e6) reject(new Error('too big')); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

async function handler(req, res, next) {
  const url = new URL(req.url, 'http://local');
  const send = (code, body, type = 'text/plain; charset=utf-8') => {
    res.statusCode = code;
    res.setHeader('Content-Type', type);
    res.end(body);
  };
  try {
    if (url.pathname === '/files' && req.method === 'GET') {
      const files = fs.readdirSync(BUILD_DIR)
        .filter((n) => /\.ya?ml$/.test(n))
        .map((n) => ({ name: n, mtime: fs.statSync(path.join(BUILD_DIR, n)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      return send(200, JSON.stringify(files), 'application/json');
    }
    if (url.pathname === '/file') {
      const p = safePath(url.searchParams.get('name'));
      if (!p) return send(400, 'bad file name (letters, digits, - _ . and .yaml only)');
      if (req.method === 'GET') {
        if (!fs.existsSync(p)) return send(404, 'not found');
        return send(200, fs.readFileSync(p, 'utf8'));
      }
      if (req.method === 'POST') {
        const text = await readBody(req);
        if (fs.existsSync(p)) {
          fs.mkdirSync(BACKUP_DIR, { recursive: true });
          fs.copyFileSync(p, path.join(BACKUP_DIR, `${path.basename(p)}.bak`));
        }
        fs.writeFileSync(p, text, 'utf8');
        return send(200, 'saved');
      }
    }
    next();
  } catch (e) {
    send(500, String(e.message || e));
  }
}

const fileApi = {
  name: 'assembly-file-api',
  configureServer(server) { server.middlewares.use('/api', handler); },
  configurePreviewServer(server) { server.middlewares.use('/api', handler); },
};

export default defineConfig({
  plugins: [fileApi],
  server: { host: '127.0.0.1', port: 5173 },
  preview: { host: '127.0.0.1', port: 4173 },
  build: { chunkSizeWarningLimit: 2000 }, // one local bundle is fine
});
