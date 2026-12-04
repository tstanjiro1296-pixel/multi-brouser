import os from 'node:os';
import fs from 'node:fs';
import pidusage from 'pidusage';
import { DATA_DIR } from '../config/browser-config.js';
import db from '../database/database.js';
import profileManager from './profile-manager.js';

export class ResourceMonitor {
  constructor() {
    this.timer = null;
    this.instanceMetrics = new Map(); // browserId -> { cpuPercent, ramMb, pids, diskBytes, tabsCount }
    this.hostMetrics = {
      cpuPercent: 0,
      totalRamMb: Math.round(os.totalmem() / (1024 * 1024)),
      usedRamMb: 0,
      freeRamMb: 0,
      ramPercent: 0,
      diskTotalBytes: 0,
      diskUsedBytes: 0,
      totalProfileBytes: 0,
      nodeHeapMb: 0,
      loadAvg1m: 0
    };
    this.prevCpuSnapshot = this.#readCpuSnapshot();
  }

  #readCpuSnapshot() {
    const cpus = os.cpus();
    let idle = 0;
    let total = 0;
    for (const cpu of cpus) {
      idle += cpu.times.idle;
      total += cpu.times.user + cpu.times.nice + cpu.times.sys + cpu.times.idle + cpu.times.irq;
    }
    return { idle, total };
  }

  #computeHostCpuPercent() {
    const current = this.#readCpuSnapshot();
    const idleDiff = current.idle - this.prevCpuSnapshot.idle;
    const totalDiff = current.total - this.prevCpuSnapshot.total;
    this.prevCpuSnapshot = current;
    if (totalDiff <= 0) return 0;
    return Number((100 - (100 * idleDiff) / totalDiff).toFixed(1));
  }

  #readDiskStats() {
    try {
      const stat = fs.statfsSync(DATA_DIR);
      const total = stat.blocks * stat.bsize;
      const free = stat.bavail * stat.bsize;
      return {
        diskTotalBytes: total,
        diskUsedBytes: Math.max(0, total - free)
      };
    } catch {
      return { diskTotalBytes: 0, diskUsedBytes: 0 };
    }
  }

  #measureProcessTreeMemoryBytes(pids) {
    if (process.platform !== 'linux' || !pids.length) return null;

    let totalRssKb = 0;
    let totalPssKb = 0;
    let totalPrivDirtyKb = 0;
    let totalAnonCleanKb = 0;
    const sharedCleanBySegment = new Map(); // `${path}@${offset}` -> max kb across pids
    let measuredPids = 0;

    for (const pid of pids) {
      try {
        const smapsPath = `/proc/${pid}/smaps`;
        if (!fs.existsSync(smapsPath)) continue;
        const lines = fs.readFileSync(smapsPath, 'utf8').split('\n');
        measuredPids += 1;

        let curKey = null;
        let curPrivDirty = 0;
        let curClean = 0;
        const perPidFileClean = new Map();

        const flushSegment = () => {
          if (curKey === null) return;
          totalPrivDirtyKb += curPrivDirty;
          if (curKey) {
            perPidFileClean.set(curKey, (perPidFileClean.get(curKey) || 0) + curClean);
          } else {
            totalAnonCleanKb += curClean;
          }
        };

        for (const line of lines) {
          if (/^[0-9a-f]+-[0-9a-f]+\s/.test(line)) {
            flushSegment();
            const parts = line.trim().split(/\s+/);
            const offset = parts[2] || '0';
            const mappedPath = parts.length >= 6 ? parts.slice(5).join(' ') : '';
            curKey = mappedPath && mappedPath.startsWith('/') ? `${mappedPath}@${offset}` : '';
            curPrivDirty = 0;
            curClean = 0;
          } else if (line.startsWith('Rss:')) {
            totalRssKb += parseInt(line.slice(4), 10) || 0;
          } else if (line.startsWith('Pss:')) {
            totalPssKb += parseInt(line.slice(4), 10) || 0;
          } else if (line.startsWith('Private_Dirty:')) {
            curPrivDirty += parseInt(line.slice(14), 10) || 0;
          } else if (line.startsWith('Private_Clean:') || line.startsWith('Shared_Clean:')) {
            curClean += parseInt(line.split(':')[1], 10) || 0;
          }
        }
        flushSegment();

        for (const [segKey, segKb] of perPidFileClean.entries()) {
          const prev = sharedCleanBySegment.get(segKey) || 0;
          if (segKb > prev) sharedCleanBySegment.set(segKey, segKb);
        }
      } catch {
        // Process may have exited concurrently
      }
    }

    if (measuredPids === 0) return null;

    // On standard Linux kernels, Pss < Rss because shared pages are divided across processes.
    // On runtimes like gVisor where Pss === Rss, deduplicate shared read-only file mappings across the tree.
    if (pids.length > 1 && totalPssKb >= totalRssKb * 0.95) {
      let dedupCleanKb = 0;
      for (const kb of sharedCleanBySegment.values()) dedupCleanKb += kb;
      return (totalPrivDirtyKb + dedupCleanKb + totalAnonCleanKb) * 1024;
    }

    return totalPssKb * 1024;
  }

  async collect(browserManager) {
    const cpuPercent = this.#computeHostCpuPercent();
    const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
    const freeRamMb = Math.round(os.freemem() / (1024 * 1024));
    const usedRamMb = Math.max(0, totalRamMb - freeRamMb);
    const ramPercent = totalRamMb > 0 ? Number(((usedRamMb / totalRamMb) * 100).toFixed(1)) : 0;
    const disk = this.#readDiskStats();
    const totalProfileBytes = profileManager.getTotalProfilesStorageBytes();

    this.hostMetrics = {
      cpuPercent,
      totalRamMb,
      usedRamMb,
      freeRamMb,
      ramPercent,
      diskTotalBytes: disk.diskTotalBytes,
      diskUsedBytes: disk.diskUsedBytes,
      totalProfileBytes,
      nodeHeapMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      loadAvg1m: Number(os.loadavg()[0].toFixed(2)),
      cpuCores: os.cpus().length,
      platform: `${os.platform()} ${os.arch()}`
    };

    const nextInstanceMetrics = new Map();
    const sessions = browserManager.getActiveSessions();
    const settings = db.getSettings();
    const now = Date.now();
    const idleTimeoutMs = (Number(settings.idleTimeoutMinutes) || 60) * 60 * 1000;
    if (!this.ramBreachCounts) this.ramBreachCounts = new Map();

    for (const [browserId, session] of sessions.entries()) {
      const pids = session.getPids();
      let totalCpu = 0;
      let totalRssBytes = 0;

      if (pids.length > 0) {
        try {
          const statsMap = await pidusage(pids);
          for (const pid of pids) {
            const st = statsMap[pid];
            if (st) {
              totalCpu += st.cpu || 0;
              totalRssBytes += st.memory || 0;
            }
          }
        } catch {
          // Process exited mid-sample
        }
      }

      const treeMemBytes = this.#measureProcessTreeMemoryBytes(pids);
      const effectiveRamBytes = treeMemBytes !== null ? treeMemBytes : totalRssBytes;
      const ramMb = Math.round(effectiveRamBytes / (1024 * 1024));
      const storage = profileManager.getStorageStats(browserId);

      nextInstanceMetrics.set(browserId, {
        browserId,
        cpuPercent: Number(totalCpu.toFixed(1)),
        ramMb,
        pids,
        mainPid: pids[0] || session.browser.pid || null,
        diskBytes: storage.totalBytes,
        tabsCount: session.tabs.size,
        viewerCount: session.viewerSockets.size
      });

      // Resource limit enforcement: allow 20s startup grace period and require 4 consecutive over-limit samples (~10s).
      // Only force-stop if host RAM is tight (<512 MB free) above soft cap OR instance hits runaway OOM cap (max(2.5x, 2800 MB)).
      const startedAtMs =
        typeof session.startedAt === 'number'
          ? session.startedAt
          : Date.parse(session.startedAt || '') || now;
      const uptimeMs = now - startedAtMs;
      const maxRam = Number(session.browser.max_ram_mb) || Number(settings.maxRamPerBrowserMb) || 2048;
      const runawayCapMb = Math.max(maxRam * 2.5, 2800);
      const hostPressureKill = freeRamMb < 512 && ramMb > maxRam;
      const runawayKill = ramMb > runawayCapMb;

      if (uptimeMs > 20_000 && maxRam >= 256 && (hostPressureKill || runawayKill)) {
        const breaches = (this.ramBreachCounts.get(browserId) || 0) + 1;
        this.ramBreachCounts.set(browserId, breaches);
        if (breaches >= 4) {
          this.ramBreachCounts.delete(browserId);
          console.warn(`[ResourceMonitor] ${browserId} exceeded RAM cap (${ramMb}MB > ${maxRam}MB, free=${freeRamMb}MB). Stopping.`);
          db.addAuditLog({
            browserId,
            action: 'resource.ram_limit_stop',
            details: `Stopped ${browserId} after exceeding memory limit (${ramMb} MB / ${maxRam} MB)`
          });
          browserManager.stopBrowser(browserId, null, true).catch(() => {});
          continue;
        }
      } else {
        this.ramBreachCounts.delete(browserId);
      }

      // Auto-clean abandoned sessions with no active viewers past idleTimeoutMinutes
      if (
        session.viewerSockets.size === 0 &&
        idleTimeoutMs > 0 &&
        now - session.lastActivityAt > idleTimeoutMs
      ) {
        console.info(`[ResourceMonitor] Auto-stopping idle session ${browserId}`);
        db.addAuditLog({
          browserId,
          action: 'session.idle_cleanup',
          details: `Automatically stopped idle session after ${settings.idleTimeoutMinutes} minutes`
        });
        browserManager.stopBrowser(browserId, null, true).catch(() => {});
      }
    }

    for (const trackedId of this.ramBreachCounts.keys()) {
      if (!sessions.has(trackedId)) {
        this.ramBreachCounts.delete(trackedId);
      }
    }

    this.instanceMetrics = nextInstanceMetrics;

    return {
      host: this.hostMetrics,
      instances: Object.fromEntries(nextInstanceMetrics.entries()),
      timestamp: new Date().toISOString()
    };
  }

  getInstanceMetric(browserId) {
    return (
      this.instanceMetrics.get(browserId) || {
        browserId,
        cpuPercent: 0,
        ramMb: 0,
        pids: [],
        mainPid: null,
        diskBytes: profileManager.getStorageStats(browserId).totalBytes,
        tabsCount: 0,
        viewerCount: 0
      }
    );
  }

  start(browserManager, io, intervalMs = 2500) {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      try {
        const snapshot = await this.collect(browserManager);
        io.emit('system:metrics', snapshot);
      } catch (err) {
        console.error('[ResourceMonitor] Error:', err.message);
      }
    }, intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export const resourceMonitor = new ResourceMonitor();
export default resourceMonitor;
