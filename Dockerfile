FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Install Chromium runtime dependencies and tini for clean child process reaping
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libatspi2.0-0 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    xdg-utils \
    xvfb \
    x11vnc \
    openbox \
    dbus-x11 \
    tini \
    && rm -rf /var/lib/apt/lists/*

# Create non-root user so Chromium never runs as root
RUN groupadd -g 1001 ghost && useradd -u 1001 -g ghost -m -s /bin/bash ghost

COPY package*.json ./
RUN npm ci --omit=dev && npx playwright install chromium

COPY . .

RUN mkdir -p /data/profiles /data/backups /data/downloads /data/uploads /app/database \
    && chown -R ghost:ghost /app /data /ms-playwright

USER ghost

EXPOSE 3000

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "backend/server.js"]
