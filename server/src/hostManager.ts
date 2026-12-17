import type Dockerode from 'dockerode';
import type { HostConfigEntry, HostHealthStatus } from '../../shared/types.js';
import type { ConfigStore } from './configStore.js';
import { DockerService } from './dockerService.js';

function parseDockerTcpOptions(endpoint: string): Dockerode.DockerOptions {
  const normalized = endpoint.startsWith('tcp://')
    ? endpoint.replace('tcp://', 'http://')
    : endpoint.includes('://')
      ? endpoint
      : `http://${endpoint}`;
  const url = new URL(normalized);
  return {
    protocol: url.protocol === 'https:' ? 'https' : 'http',
    host: url.hostname,
    port: Number(url.port) || (url.protocol === 'https:' ? 2376 : 2375),
  };
}

export class HostManager {
  private dockerServices = new Map<string, DockerService>();

  constructor(
    private config: ConfigStore,
    localService: DockerService
  ) {
    this.dockerServices.set('local', localService);
  }

  getDockerService(hostId = 'local'): DockerService {
    if (hostId === 'local' || !hostId) {
      return this.dockerServices.get('local')!;
    }
    const existing = this.dockerServices.get(hostId);
    if (existing) return existing;

    const entry = this.config.getHosts().find((h) => h.id === hostId);
    if (!entry || entry.kind !== 'docker_tcp') {
      return this.dockerServices.get('local')!;
    }
    const svc = new DockerService(parseDockerTcpOptions(entry.endpoint));
    this.dockerServices.set(hostId, svc);
    return svc;
  }

  getHostEntry(hostId = 'local'): HostConfigEntry | undefined {
    return this.config.getHosts().find((h) => h.id === hostId);
  }

  removeCachedHost(hostId: string): void {
    if (hostId !== 'local') {
      this.dockerServices.delete(hostId);
    }
  }

  async listHostStatuses(): Promise<HostHealthStatus[]> {
    const hosts = this.config.getHosts();
    return Promise.all(
      hosts.map(async (h): Promise<HostHealthStatus> => {
        if (h.kind === 'wrenchler_agent') {
          try {
            const base = h.endpoint.replace(/\/$/, '');
            const headers: Record<string, string> = {};
            if (h.token) headers.Authorization = `Bearer ${h.token}`;
            const [healthRes, contRes] = await Promise.all([
              fetch(`${base}/api/health`, { headers, signal: AbortSignal.timeout(2500) }),
              fetch(`${base}/api/containers`, { headers, signal: AbortSignal.timeout(2500) }),
            ]);
            const health = (await healthRes.json()) as { ok?: boolean; dockerVersion?: string };
            const cont = (await contRes.json()) as { containers?: unknown[] };
            return {
              id: h.id,
              name: h.name,
              kind: h.kind,
              endpoint: h.endpoint,
              connected: Boolean(health.ok),
              containerCount: cont.containers?.length ?? 0,
              dockerVersion: health.dockerVersion,
            };
          } catch (err) {
            return {
              id: h.id,
              name: h.name,
              kind: h.kind,
              endpoint: h.endpoint,
              connected: false,
              containerCount: 0,
              error: (err as Error).message,
            };
          }
        }

        const svc = this.getDockerService(h.id);
        try {
          const connected = await svc.isConnected();
          if (!connected) {
            return {
              id: h.id,
              name: h.name,
              kind: h.kind,
              endpoint: h.endpoint,
              connected: false,
              containerCount: 0,
              error: 'Docker daemon unreachable',
            };
          }
          const [ver, list] = await Promise.all([svc.getDockerVersion(), svc.listContainers()]);
          return {
            id: h.id,
            name: h.name,
            kind: h.kind,
            endpoint: h.endpoint,
            connected: true,
            containerCount: list.containers.length,
            dockerVersion: ver,
          };
        } catch (err) {
          return {
            id: h.id,
            name: h.name,
            kind: h.kind,
            endpoint: h.endpoint,
            connected: false,
            containerCount: 0,
            error: (err as Error).message,
          };
        }
      })
    );
  }
}
