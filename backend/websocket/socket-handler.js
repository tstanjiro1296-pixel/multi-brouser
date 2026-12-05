import browserManager from '../../browser-engine/browser-manager.js';
import { verifySessionToken } from '../services/auth-service.js';

export function registerSocketHandlers(io) {
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    const verified = verifySessionToken(token);
    if (!verified) {
      return next(new Error('Unauthorized WebSocket connection.'));
    }
    socket.user = verified.user;
    socket.sessionInfo = verified.session;
    return next();
  });

  io.on('connection', (socket) => {
    function authorizeSession(browserId) {
      const browser = browserManager.getBrowserForUser(browserId, socket.user);
      if (!browser) throw new Error('Browser instance not found.');
      const session = browserManager.getSession(browserId);
      if (!session) throw new Error('Browser session is not running.');
      return session;
    }

    socket.on('viewer:observe', async ({ browserId }, ack) => {
      try {
        const session = authorizeSession(browserId);
        const room = session.getRoomName();
        await socket.join(room);
        ack?.({
          ok: true,
          pendingFileChooser: session.getPendingFileChooserState?.() || { active: false, multiple: false }
        });
      } catch (err) {
        ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('viewer:unobserve', async ({ browserId }) => {
      const session = browserManager.getSession(browserId);
      if (session) {
        await socket.leave(session.getRoomName());
      }
    });

    socket.on('viewer:filechooser:cancel', ({ browserId }) => {
      try {
        const session = authorizeSession(browserId);
        session.clearPendingFileChooser?.();
      } catch {
        // Ignore stale cancel
      }
    });
  });
}
