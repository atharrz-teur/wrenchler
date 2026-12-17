import type Dockerode from 'dockerode';
import type { ContainerUpdateInfo } from '../../shared/types.js';

export interface ParsedImageRef {
  raw: string;
  registry: string;
  repository: string;
  tag: string;
  pinnedDigest?: string;
  hasExplicitNamespaceOrRegistry: boolean;
}

const PUBLIC_REGISTRIES = new Set([
  'registry-1.docker.io',
  'docker.io',
  'index.docker.io',
  'ghcr.io',
  'quay.io',
  'lscr.io',
  'gcr.io',
  'registry.k8s.io',
  'mcr.microsoft.com',
]);

const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');

export function parseImageReference(rawImage: string): ParsedImageRef {
  const trimmed = rawImage.trim();
  const atIdx = trimmed.indexOf('@');
  const pinnedDigest = atIdx >= 0 ? trimmed.slice(atIdx + 1) : undefined;
  const withoutDigest = atIdx >= 0 ? trimmed.slice(0, atIdx) : trimmed;

  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  const hasTag = lastColon > lastSlash;
  const namePart = hasTag ? withoutDigest.slice(0, lastColon) : withoutDigest;
  const tag = hasTag ? withoutDigest.slice(lastColon + 1) || 'latest' : 'latest';

  const parts = namePart.split('/');
  if (parts.length === 1) {
    return {
      raw: trimmed,
      registry: 'registry-1.docker.io',
      repository: `library/${parts[0]}`,
      tag,
      pinnedDigest,
      hasExplicitNamespaceOrRegistry: false,
    };
  }

  const first = parts[0];
  const looksLikeDomain = first.includes('.') || first.includes(':') || first === 'localhost';
  if (looksLikeDomain) {
    const normalizedRegistry =
      first === 'docker.io' || first === 'index.docker.io' ? 'registry-1.docker.io' : first;
    return {
      raw: trimmed,
      registry: normalizedRegistry,
      repository: parts.slice(1).join('/'),
      tag,
      pinnedDigest,
      hasExplicitNamespaceOrRegistry: true,
    };
  }

  return {
    raw: trimmed,
    registry: 'registry-1.docker.io',
    repository: namePart,
    tag,
    pinnedDigest,
    hasExplicitNamespaceOrRegistry: true,
  };
}

export function isPublicRegistryHost(registry: string): boolean {
  return PUBLIC_REGISTRIES.has(registry.toLowerCase());
}

function parseBearerChallenge(header: string): { realm?: string; service?: string; scope?: string } {
  const params: Record<string, string> = {};
  const regex = /(\w+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(header)) !== null) {
    params[match[1].toLowerCase()] = match[2];
  }
  return params;
}

async function fetchRemoteManifestDigest(ref: ParsedImageRef): Promise<string | null> {
  const manifestUrl = `https://${ref.registry}/v2/${ref.repository}/manifests/${ref.tag}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  try {
    let res = await fetch(manifestUrl, {
      method: 'HEAD',
      headers: { Accept: MANIFEST_ACCEPT },
      signal: controller.signal,
    });

    if (res.status === 401) {
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      const challenge = parseBearerChallenge(wwwAuth);
      if (!challenge.realm) return null;

      const tokenUrl = new URL(challenge.realm);
      if (challenge.service) tokenUrl.searchParams.set('service', challenge.service);
      tokenUrl.searchParams.set(
        'scope',
        challenge.scope || `repository:${ref.repository}:pull`
      );

      const tokenRes = await fetch(tokenUrl.toString(), { signal: controller.signal });
      if (!tokenRes.ok) return null;
      const tokenBody = (await tokenRes.json()) as { token?: string; access_token?: string };
      const token = tokenBody.token ?? tokenBody.access_token;
      if (!token) return null;

      res = await fetch(manifestUrl, {
        method: 'HEAD',
        headers: {
          Accept: MANIFEST_ACCEPT,
          Authorization: `Bearer ${token}`,
        },
        signal: controller.signal,
      });
    }

    if (!res.ok) return null;
    return res.headers.get('docker-content-digest');
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function checkImageUpdate(
  docker: Dockerode,
  containerId: string,
  imageName: string
): Promise<ContainerUpdateInfo> {
  const checkedAt = Date.now();
  const parsed = parseImageReference(imageName);

  if (parsed.pinnedDigest) {
    return {
      containerId,
      image: imageName,
      isOpenSource: isPublicRegistryHost(parsed.registry),
      registry: parsed.registry,
      repository: parsed.repository,
      tag: parsed.tag,
      localDigest: parsed.pinnedDigest,
      status: 'pinned_digest',
      checkedAt,
    };
  }

  let repoDigests: string[] = [];
  let sourceUrl: string | undefined;
  try {
    const info = await docker.getImage(imageName).inspect();
    repoDigests = info.RepoDigests ?? [];
    const labels = info.Config?.Labels ?? {};
    sourceUrl =
      labels['org.opencontainers.image.source'] ||
      labels['org.opencontainers.image.url'] ||
      undefined;
  } catch {
    // ignore inspect errors
  }

  const localDigest = repoDigests
    .map((d) => d.split('@')[1])
    .find((d) => Boolean(d));

  if (!isPublicRegistryHost(parsed.registry)) {
    return {
      containerId,
      image: imageName,
      isOpenSource: false,
      registry: parsed.registry,
      repository: parsed.repository,
      tag: parsed.tag,
      sourceUrl,
      localDigest,
      status: 'local_only',
      checkedAt,
    };
  }

  const remoteDigest = await fetchRemoteManifestDigest(parsed);
  if (!remoteDigest) {
    // If no public manifest was found (e.g. local custom image like wrenchler:latest), treat single-segment or missing public repo as local-only.
    return {
      containerId,
      image: imageName,
      isOpenSource: Boolean(sourceUrl),
      registry: parsed.registry,
      repository: parsed.repository,
      tag: parsed.tag,
      sourceUrl,
      localDigest,
      status: parsed.hasExplicitNamespaceOrRegistry && sourceUrl ? 'check_failed' : 'local_only',
      checkedAt,
    };
  }

  const matchesLocal = repoDigests.some((d) => d.endsWith(`@${remoteDigest}`));
  return {
    containerId,
    image: imageName,
    isOpenSource: true,
    registry: parsed.registry,
    repository: parsed.repository,
    tag: parsed.tag,
    sourceUrl,
    localDigest,
    remoteDigest,
    status: matchesLocal ? 'up_to_date' : 'update_available',
    checkedAt,
  };
}

export async function updateContainerInPlace(
  docker: Dockerode,
  containerId: string
): Promise<{ updatedContainerId: string; image: string; rolledBack: boolean }> {
  const existing = docker.getContainer(containerId);
  const inspected = await existing.inspect();
  const originalName = inspected.Name.replace(/^\//, '');
  const imageName = inspected.Config?.Image;

  if (!imageName) {
    throw new Error('Container has no image name');
  }

  const check = await checkImageUpdate(docker, containerId, imageName);
  if (!check.isOpenSource) {
    throw new Error(`Image "${imageName}" is a local/private image and cannot be pulled from a public open-source registry`);
  }

  // 1. Pull latest manifest/layers
  const pullStream = await docker.pull(imageName);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(pullStream, (err: Error | null) => {
      if (err) reject(err);
      else resolve();
    });
  });

  // 2. Capture full container spec & multi-network endpoints
  const endpointsConfig: Dockerode.EndpointsConfig = {};
  for (const [netName, netCfg] of Object.entries(inspected.NetworkSettings?.Networks ?? {})) {
    const customAliases = ((netCfg.Aliases ?? []) as string[]).filter((a: string) => !inspected.Id.startsWith(a));
    endpointsConfig[netName] = {
      Aliases: customAliases.length > 0 ? customAliases : undefined,
      IPAMConfig: netCfg.IPAMConfig ?? undefined,
    };
  }

  const wasRunning = Boolean(inspected.State?.Running);
  const backupName = `${originalName}-wrenchler-backup-${Date.now()}`;

  // 3. Rename & stop old container safely (allows automatic rollback on failure)
  await existing.rename({ name: backupName });
  if (wasRunning) {
    await existing.stop();
  }

  let newContainer: Dockerode.Container | null = null;
  try {
    newContainer = await docker.createContainer({
      name: originalName,
      Image: imageName,
      Cmd: inspected.Config?.Cmd ?? undefined,
      Entrypoint: inspected.Config?.Entrypoint ?? undefined,
      Env: inspected.Config?.Env ?? undefined,
      Labels: inspected.Config?.Labels ?? undefined,
      ExposedPorts: inspected.Config?.ExposedPorts ?? undefined,
      WorkingDir: inspected.Config?.WorkingDir || undefined,
      User: inspected.Config?.User || undefined,
      Tty: inspected.Config?.Tty ?? false,
      OpenStdin: inspected.Config?.OpenStdin ?? false,
      HostConfig: inspected.HostConfig,
      NetworkingConfig:
        Object.keys(endpointsConfig).length > 0
          ? { EndpointsConfig: endpointsConfig }
          : undefined,
    });

    if (wasRunning) {
      await newContainer.start();
    }

    await existing.remove({ force: false }).catch(() => {});
    return {
      updatedContainerId: newContainer.id,
      image: imageName,
      rolledBack: false,
    };
  } catch (err) {
    // Automatic rollback: remove failed new container, restore original name and running state
    if (newContainer) {
      await newContainer.remove({ force: true }).catch(() => {});
    }
    await existing.rename({ name: originalName }).catch(() => {});
    if (wasRunning) {
      await existing.start().catch(() => {});
    }
    throw new Error(`Update failed and rolled back to previous container: ${(err as Error).message}`);
  }
}
