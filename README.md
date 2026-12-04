# Ghost MultiBrowser Cloud

Production-oriented multi-instance cloud Chromium browser management platform built with Node.js, Express, Socket.IO, SQLite, Playwright, Xvfb, Openbox, x11vnc, and noVNC.

## Real Graphical Chromium + noVNC Architecture

- **Graphical Display Per Browser (`browser-engine/desktop-launcher.js`)**: Every running browser instance provisions an isolated `Xvfb` virtual X11 display (`:100`, `:101`, ...), an `openbox` window manager, a **real graphical Chromium binary** (`--user-data-dir`, `--disk-cache-dir`, full tabs, omnibox, bookmarks, history, settings, DevTools, downloads, and uploads), and a localhost-only `x11vnc` server.
- **noVNC WebSocket Proxy (`backend/websocket/vnc-proxy.js`)**: Authenticated single-use VNC tickets bridge `@novnc/novnc` RFB WebSockets over port `3000` (`/vnc-ws/<browserId>`) directly to the local `x11vnc` instance without exposing VNC ports externally.
- **Browser Binary & Profile Importer (`browser-engine/browser-detector.js` & `profile-manager.js`)**:
  - Scans host Chromium/Chrome installations and queries real binary versions.
  - Copies imported host user-data directories or `.zip` profile archives into isolated `DATA_DIR/profiles/<id>/` directories before launching—never sharing one profile across two running browsers.

## Windows 11 Development vs. Linux Server Deployment

1. **Running Locally on Windows 11**:
   - Detects local Windows browsers (`C:\Program Files\Google\Chrome\Application\chrome.exe`, `%LOCALAPPDATA%\Chromium\Application\chrome.exe`) and Windows `User Data` folders.
   - Because `Xvfb` and `x11vnc` are Linux X11 tools, native Windows Node launches fall back to Playwright browser streaming (`cdp_stream`), or you can run the full Linux X11 + noVNC stack on Windows 11 via Docker Desktop.
2. **Running Remotely on a Linux Server / Docker**:
   - A Windows `.exe` cannot execute inside a Linux container. Linux hosts run native Linux Chromium binaries inside isolated `Xvfb` + `Openbox` virtual displays.
3. **Migrating Windows 11 Profiles to Linux Cloud**:
   - Zip your Windows `User Data` profile directory, open **Import Browser** -> **Import Browser Profile**, and upload the `.zip` archive. Ghost extracts it safely into an isolated Linux profile directory and streams the live browser via noVNC.

## Local Installation (Ubuntu / Linux / macOS)

```bash
cp .env.example .env
npm install
npx playwright install chromium
sudo apt-get install -y xvfb x11vnc openbox
npm start
```

## Docker & Windows 11 Docker Desktop Deployment

```bash
cp .env.example .env
# Set a strong SESSION_SECRET in .env
docker compose up -d --build
```

## Ubuntu VPS + Nginx HTTPS Reverse Proxy

1. Copy `nginx.conf.example` to `/etc/nginx/sites-available/ghost-multibrowser`.
2. Enable TLS with Certbot (`certbot --nginx -d browsers.example.com`).
3. Ensure WebSocket `Upgrade` / `Connection` headers are forwarded for both `/socket.io/` and `/vnc-ws/`.
