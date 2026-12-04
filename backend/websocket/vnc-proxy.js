import crypto from 'node:crypto';
import net from 'node:net';
import { WebSocketServer } from 'ws';
import browserManager from '../../browser-engine/browser-manager.js';

const vncTickets = new Map(); // ticket -> { browserId, userId, expiresAt }

export function issueVncTicket(browserId, userId) {
  const now = Date.now();
  for (const [k, v] of vncTickets.entries()) {
    if (v.expiresAt <= now) vncTickets.delete(k);
  }
  const ticket = crypto.randomBytes(24).toString('hex');
  vncTickets.set(ticket, {
    browserId,
    userId,
    expiresAt: now + 30_000
  });
  return ticket;
}

export function setupVncWebSocketProxy(httpServer) {
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    handleProtocols: (protocols) => {
      if (protocols.has('binary')) return 'binary';
      const first = protocols.values().next();
      return first && !first.done ? first.value : false;
    }
  });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch {
      return;
    }

    if (!url.pathname.startsWith('/vnc-ws/')) {
      return; // Let Socket.IO or other handlers process their own paths
    }

    socket.on('error', () => {});

    const browserId = url.pathname.slice('/vnc-ws/'.length).replace(/\/+$/, '');
    const ticket = url.searchParams.get('ticket');
    const record = ticket ? vncTickets.get(ticket) : null;

    if (!record || record.expiresAt <= Date.now() || record.browserId !== browserId) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    vncTickets.delete(ticket);

    const session = browserManager.getSession(browserId);
    if (!session || session.closing || session.mode !== 'desktop_novnc' || !session.vncPort) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, session);
    });
  });

  wss.on('connection', (ws, _req, session) => {
    let vncConnected = false;
    let cleanedUp = false;
    const pendingClientMessages = [];

    const vncSocket = net.connect({
      host: '127.0.0.1',
      port: session.vncPort
    });
    vncSocket.setNoDelay(true);

    session.viewerSockets?.add(ws);
    session.touchActivity?.();

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      pendingClientMessages.length = 0;
      session.viewerSockets?.delete(ws);
      try {
        vncSocket.destroy();
      } catch {
        // Ignore
      }
      try {
        if (ws.readyState === ws.OPEN) {
          ws.close();
        } else if (ws.readyState === ws.CONNECTING) {
          ws.terminate();
        }
      } catch {
        // Ignore
      }
    };

    vncSocket.on('connect', () => {
      vncConnected = true;
      while (pendingClientMessages.length > 0 && vncSocket.writable) {
        vncSocket.write(pendingClientMessages.shift());
      }
    });

    vncSocket.on('data', (chunk) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk, { binary: true });
      }
    });

    ws.on('message', (data) => {
      session.touchActivity?.();
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (!vncConnected) {
        if (pendingClientMessages.length < 64) {
          pendingClientMessages.push(buf);
        }
        return;
      }
      if (vncSocket.writable) {
        vncSocket.write(buf);
      }
    });

    const isExpectedReset = (err) =>
      session.closing ||
      err?.code === 'ECONNRESET' ||
      err?.code === 'EPIPE' ||
      err?.code === 'ECONNABORTED';

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      if (!isExpectedReset(err)) {
        console.warn(`[VncProxy] WebSocket notice for ${session.browser?.id}: ${err.message}`);
      }
      cleanup();
    });
    vncSocket.on('close', cleanup);
    vncSocket.on('error', (err) => {
      if (!isExpectedReset(err)) {
        console.warn(`[VncProxy] VNC socket notice for ${session.browser?.id} (port ${session.vncPort}): ${err.message}`);
      }
      cleanup();
    });
  });

  return wss;
}
