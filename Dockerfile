FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    CHROMIUM_NO_SANDBOX=true

WORKDIR /app

# Install all requested X11 / noVNC desktop packages, fonts, and system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    procps \
    python3 \
    make \
    g++ \
    xvfb \
    x11vnc \
    openbox \
    x11-utils \
    x11-xserver-utils \
    novnc \
    websockify \
    dbus \
    dbus-x11 \
    fonts-liberation \
    fonts-dejavu \
    tini \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user so browser processes and web server run safely
RUN groupadd -g 1001 ghost && useradd -u 1001 -g ghost -m -s /bin/bash ghost

# Copy package manifests and lockfile, install production dependencies, and install Chromium with full Linux deps
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
    && npx playwright install --with-deps chromium \
    && apt-get purge -y --auto-remove python3 make g++ \
    && rm -rf /var/lib/apt/lists/* /root/.npm /tmp/*

# Copy application source
COPY . .

# Prepare isolated storage and database directories owned by ghost user
RUN mkdir -p /data/profiles /data/backups /data/downloads /data/uploads \
    /app/database /app/storage/profiles /app/storage/backups /app/storage/downloads /app/storage/uploads \
    && chown -R ghost:ghost /app /data /ms-playwright

USER ghost

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "backend/server.js"]
