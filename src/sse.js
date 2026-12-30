'use strict';

/**
 * Server-Sent Events (SSE) hub for pushing real-time seat availability
 * and organizer activity updates to connected browsers.
 */
class SseHub {
  constructor() {
    this.publicClients = new Set();
    this.organizerClients = new Set();
  }

  subscribe(res, { isOrganizer = false } = {}) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    this.publicClients.add(res);
    if (isOrganizer) this.organizerClients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        this.remove(res);
      }
    }, 25000);
    if (typeof heartbeat.unref === 'function') heartbeat.unref();

    const cleanup = () => {
      clearInterval(heartbeat);
      this.remove(res);
    };
    res.on('close', cleanup);
    res.on('error', cleanup);
  }

  remove(res) {
    this.publicClients.delete(res);
    this.organizerClients.delete(res);
  }

  broadcast(eventName, data, { organizerOnly = false } = {}) {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    const targets = organizerOnly ? this.organizerClients : this.publicClients;
    for (const res of targets) {
      try {
        res.write(payload);
      } catch {
        this.remove(res);
      }
    }
  }
}

module.exports = new SseHub();
