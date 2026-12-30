'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { initDb, closeDb } = require('./db');
const { setSecurityHeaders, sendJson, resolveSessionUser, HttpError } = require('./middleware');
const { expireOverdueReservations } = require('./services/bookingService');
const { handleApi } = require('./routes/api');

const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }

  const candidate = path.resolve(PUBLIC_DIR, `.${relPath}`);
  // Prevent directory traversal
  if (!candidate.startsWith(PUBLIC_DIR + path.sep) && candidate !== path.join(PUBLIC_DIR, 'index.html')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  let filePath = candidate;
  let exists = fs.existsSync(filePath) && fs.statSync(filePath).isFile();

  // SPA fallback for extension-less client routes (/checkout, /tickets, /organizer, /login)
  if (!exists && !path.extname(relPath)) {
    filePath = path.join(PUBLIC_DIR, 'index.html');
    exists = fs.existsSync(filePath);
  }

  if (!exists) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl = !config.isProd || ext === '.html' ? 'no-cache' : 'public, max-age=3600';

  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': cacheControl,
  });
  fs.createReadStream(filePath).pipe(res);
}

function createServer() {
  initDb();

  const server = http.createServer(async (req, res) => {
    setSecurityHeaders(res);
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (urlObj.pathname.startsWith('/api/')) {
      try {
        const user = resolveSessionUser(req);
        await handleApi(req, res, urlObj, user);
      } catch (err) {
        if (err instanceof HttpError) {
          return sendJson(res, err.statusCode, {
            error: err.message,
            code: err.code,
            details: err.details,
          });
        }
        console.error('[API ERROR]', req.method, urlObj.pathname, err);
        return sendJson(res, 500, {
          error: 'An unexpected server error occurred. Please try again.',
          code: 'INTERNAL_ERROR',
        });
      }
      return;
    }

    serveStatic(req, res, urlObj.pathname);
  });

  // Background sweeper: release abandoned 5-minute seat holds every 5 seconds
  const sweeper = setInterval(() => {
    try {
      expireOverdueReservations();
    } catch (err) {
      console.error('[SWEEPER ERROR]', err.message);
    }
  }, config.sweepIntervalMs);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  return { server, sweeper };
}

if (require.main === module) {
  const { server, sweeper } = createServer();
  server.listen(config.port, config.host, () => {
    console.log(`\n  FestPass (AURORA '26) listening on http://localhost:${config.port}`);
    console.log(`  Payment mode : ${config.razorpay.isLive ? 'RAZORPAY TEST MODE (Live API)' : 'SANDBOX SIMULATION (No RAZORPAY_KEY_ID set)'}`);
    console.log(`  Database     : ${config.dbPath}`);
    console.log(`  Organizer    : ${config.seedOrganizer.email}\n`);
  });

  const shutdown = () => {
    clearInterval(sweeper);
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createServer };
