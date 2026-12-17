import type { AlertEngine } from './alertEngine.js';
import type { ConfigStore } from './configStore.js';
import type { DockerService } from './dockerService.js';

function isSameScheduleWindow(lastRunAt: number | undefined, cadence: 'daily' | 'weekly', hour: number): boolean {
  const now = new Date();
  if (now.getHours() !== hour) return true;
  if (cadence === 'weekly' && now.getDay() !== 0) return true; // Sunday
  if (!lastRunAt) return false;
  const last = new Date(lastRunAt);
  if (cadence === 'daily') {
    return (
      last.getFullYear() === now.getFullYear() &&
      last.getMonth() === now.getMonth() &&
      last.getDate() === now.getDate()
    );
  }
  return Date.now() - lastRunAt < 6 * 86400_000;
}

export class MaintenanceScheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private config: ConfigStore,
    private dockerService: DockerService,
    private alertEngine: AlertEngine
  ) {
    this.timer = setInterval(() => {
      void this.tick();
    }, 60_000);
  }

  async runPruneNow(): Promise<{ reclaimedBytes: number; deletedCount: number }> {
    const sched = this.config.getPruneSchedule();
    let reclaimedBytes = 0;
    let deletedCount = 0;

    // Never auto-prune volumes.
    if (sched.includeDanglingImages) {
      const res = await this.dockerService.pruneStorage('dangling_images');
      reclaimedBytes += res.reclaimedBytes;
      deletedCount += res.deletedCount;
    }
    if (sched.includeStoppedContainers) {
      const res = await this.dockerService.pruneStorage('containers');
      reclaimedBytes += res.reclaimedBytes;
      deletedCount += res.deletedCount;
    }
    if (sched.includeBuildCache) {
      const res = await this.dockerService.pruneStorage('build_cache');
      reclaimedBytes += res.reclaimedBytes;
      deletedCount += res.deletedCount;
    }

    this.config.updatePruneSchedule({
      lastRunAt: Date.now(),
      lastReclaimedBytes: reclaimedBytes,
    });
    return { reclaimedBytes, deletedCount };
  }

  async runUpdatesNow(): Promise<{ updatedCount: number; checkedCount: number }> {
    const sched = this.config.getUpdateSchedule();
    const [containersRes, updates] = await Promise.all([
      this.dockerService.listContainers(),
      this.dockerService.checkContainerUpdates(true),
    ]);

    const updateById = new Map(updates.map((u) => [u.containerId, u]));
    let updatedCount = 0;

    for (const c of containersRes.containers) {
      const u = updateById.get(c.id);
      if (!u || !u.isOpenSource || u.status !== 'update_available') continue;

      const detailRes = await this.dockerService.getContainerDetail(c.id, false);
      const labels = detailRes.detail?.labels ?? {};
      const optLabel = labels['dev.wrenchler.update'] ?? labels['dev.dozzle.update'];

      if (optLabel === 'off') continue;
      if (sched.scope === 'wrenchler_only' && c.name !== 'wrenchler') continue;
      if (sched.scope === 'labelled' && optLabel !== 'auto' && c.name !== 'wrenchler') continue;

      try {
        await this.dockerService.updateContainer(c.id);
        await this.alertEngine.notifyContainerUpdated(c.name, c.image);
        updatedCount += 1;
      } catch {
        // automatic rollback already protects the running container
      }
    }

    this.config.updateUpdateSchedule({
      lastRunAt: Date.now(),
      lastUpdatedCount: updatedCount,
    });
    return { updatedCount, checkedCount: updates.length };
  }

  private async tick(): Promise<void> {
    if (!(await this.dockerService.isConnected())) return;

    const pruneSched = this.config.getPruneSchedule();
    if (
      pruneSched.enabled &&
      !isSameScheduleWindow(pruneSched.lastRunAt, pruneSched.cadence, pruneSched.hour)
    ) {
      await this.runPruneNow().catch(() => {});
    }

    const updateSched = this.config.getUpdateSchedule();
    if (
      updateSched.enabled &&
      !isSameScheduleWindow(updateSched.lastRunAt, updateSched.cadence, updateSched.hour)
    ) {
      await this.runUpdatesNow().catch(() => {});
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
