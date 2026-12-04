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
    const joinedBrowsers = new Set();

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

    socket.on('viewer:join', async ({ browserId }, ack) => {
      try {
        const session = authorizeSession(browserId);
        const room = session.getRoomName();
        await socket.join(room);
        joinedBrowsers.add(browserId);
        await session.addViewerSocket(socket.id);
        ack?.({
          ok: true,
          tabs: session.getTabsSummary(),
          activeTabId: session.activeTabId,
          pendingFileChooser: session.getPendingFileChooserState?.() || { active: false, multiple: false },
          viewport: {
            width: session.browser.screen_width,
            height: session.browser.screen_height
          }
        });
      } catch (err) {
        ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('viewer:leave', async ({ browserId }) => {
      const session = browserManager.getSession(browserId);
      if (session) {
        await socket.leave(session.getRoomName());
        await session.removeViewerSocket(socket.id);
      }
      joinedBrowsers.delete(browserId);
    });

    socket.on('viewer:mouse', async ({ browserId, event }) => {
      try {
        const session = authorizeSession(browserId);
        await session.dispatchMouse(event);
      } catch {
        // Ignore stale event
      }
    });

    socket.on('viewer:key', async ({ browserId, event }) => {
      try {
        const session = authorizeSession(browserId);
        await session.dispatchKey(event);
      } catch {
        // Ignore stale event
      }
    });

    socket.on('viewer:paste', async ({ browserId, text }) => {
      try {
        const session = authorizeSession(browserId);
        await session.insertText(text);
      } catch {
        // Ignore stale event
      }
    });

    socket.on('viewer:navigate', async ({ browserId, url }, ack) => {
      try {
        const session = authorizeSession(browserId);
        await session.navigate(url);
        ack?.({ ok: true });
      } catch (err) {
        ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('viewer:back', async ({ browserId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.goBack();
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:forward', async ({ browserId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.goForward();
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:reload', async ({ browserId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.reload();
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:home', async ({ browserId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.goHome();
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:tab:create', async ({ browserId, url }, ack) => {
      try {
        const session = authorizeSession(browserId);
        const tabs = await session.createTab(url);
        ack?.({ ok: true, tabs });
      } catch (err) {
        ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('viewer:tab:switch', async ({ browserId, tabId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.switchTab(tabId);
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:tab:close', async ({ browserId, tabId }) => {
      try {
        const session = authorizeSession(browserId);
        await session.closeTab(tabId);
      } catch {
        // Ignore
      }
    });

    socket.on('viewer:zoom', async ({ browserId, zoom }) => {
      try {
        const session = authorizeSession(browserId);
        await session.setZoom(zoom);
      } catch {
        // Ignore
      }
    });

    socket.on('disconnect', async () => {
      for (const browserId of joinedBrowsers) {
        const session = browserManager.getSession(browserId);
        if (session) {
          await session.removeViewerSocket(socket.id);
        }
      }
      joinedBrowsers.clear();
    });
  });
}
