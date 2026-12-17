import type {
  ContainerDetail,
  ContainerSummary,
  DockerNetworkInfo,
  NetworkMapEdge,
  NetworkMapGraph,
  PeerLink,
} from '../../shared/types.js';

function extractHostTokensFromEnv(envList: string[]): Array<{ key: string; host: string }> {
  const results: Array<{ key: string; host: string }> = [];
  for (const item of envList) {
    const eqIdx = item.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = item.slice(0, eqIdx).trim();
    const val = item.slice(eqIdx + 1).trim();
    if (!val) continue;

    // Match URL-shaped env vars like http://waha:3000/api, redis://redis-cache:6379, nats://nats-broker:4222
    const urlMatch = val.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^/@\s]+@)?([a-zA-Z0-9_.-]+)(?::\d+)?/);
    if (urlMatch?.[1]) {
      results.push({ key, host: urlMatch[1].toLowerCase() });
      continue;
    }

    // Match *_HOST env vars like DB_HOST=mysql_db, ICECAST_HOST=icecast, PMA_HOST=mysql
    if (/(?:^|_)HOST$/i.test(key) && /^[a-zA-Z0-9_.-]+$/.test(val)) {
      results.push({ key, host: val.toLowerCase() });
    }
  }
  return results;
}

export function extractContainerPeerLinks(containers: ContainerDetail[]): PeerLink[] {
  const links: PeerLink[] = [];
  const pairSet = new Set<string>();

  const byStackService = new Map<string, ContainerDetail>();
  const byHostAlias = new Map<string, ContainerDetail[]>();
  const byStack = new Map<string, ContainerDetail[]>();

  const registerAlias = (alias: string, container: ContainerDetail) => {
    const key = alias.trim().toLowerCase();
    if (!key || key === 'localhost' || key === '127.0.0.1' || key === '0.0.0.0') return;
    const list = byHostAlias.get(key) ?? [];
    if (!list.includes(container)) list.push(container);
    byHostAlias.set(key, list);
  };

  for (const c of containers) {
    registerAlias(c.name, c);
    const stack = c.stack ?? c.labels['com.docker.compose.project'];
    const svc = c.service ?? c.labels['com.docker.compose.service'];
    if (stack && svc) {
      byStackService.set(`${stack}::${svc}`, c);
    }
    if (stack) {
      const arr = byStack.get(stack) ?? [];
      arr.push(c);
      byStack.set(stack, arr);
    }
    for (const net of c.networkDetails) {
      for (const alias of net.aliases) {
        registerAlias(alias, c);
      }
    }
  }

  const addPeerLink = (
    src: ContainerDetail,
    dst: ContainerDetail,
    kind: PeerLink['kind'],
    label: string,
    stackName?: string
  ) => {
    if (src.id === dst.id) return;
    const sortedPair = [src.id, dst.id].sort().join('<->');
    const dedupKey = `${kind}::${sortedPair}`;
    if (pairSet.has(dedupKey)) return;
    pairSet.add(dedupKey);
    links.push({
      id: `${kind}::${src.shortId}->${dst.shortId}`,
      sourceId: src.id,
      targetId: dst.id,
      kind,
      label,
      stackName,
      active: src.state === 'running' && dst.state === 'running',
    });
  };

  // 1. Explicit Docker Compose depends_on & Env Host/Service references
  for (const c of containers) {
    const stack = c.stack ?? c.labels['com.docker.compose.project'];
    const depsRaw = c.labels['com.docker.compose.depends_on'];
    if (stack && depsRaw) {
      for (const part of depsRaw.split(',')) {
        const depService = part.split(':')[0]?.trim();
        if (!depService) continue;
        const target = byStackService.get(`${stack}::${depService}`);
        if (target) {
          addPeerLink(c, target, 'depends_on', `depends_on:${depService}`, stack);
        }
      }
    }

    for (const { key, host } of extractHostTokensFromEnv(c.env)) {
      const targets = byHostAlias.get(host) ?? [];
      for (const target of targets) {
        if (target.id === c.id) continue;
        // Prefer matching on a shared network
        const sharesNetwork = c.networks.some((n) => target.networks.includes(n));
        if (sharesNetwork || c.networks.length === 0) {
          addPeerLink(c, target, 'env_ref', key, stack);
        }
      }
    }
  }

  // 2. Bind containers in the same Compose stack into a cohesive connected cluster
  for (const [stack, members] of byStack.entries()) {
    if (members.length < 2) continue;
    const anchor = members.find((m) => (m.service ?? '').includes('loadbalancer') || (m.service ?? '').includes('web')) ?? members[0];
    for (const m of members) {
      if (m.id === anchor.id) continue;
      const alreadyDirect =
        pairSet.has(`depends_on::${[anchor.id, m.id].sort().join('<->')}`) ||
        pairSet.has(`env_ref::${[anchor.id, m.id].sort().join('<->')}`);
      if (!alreadyDirect) {
        addPeerLink(anchor, m, 'stack_cluster', `stack:${stack}`, stack);
      }
    }
  }

  return links;
}

export function buildNetworkMapGraph(
  dockerConnected: boolean,
  networks: DockerNetworkInfo[],
  containers: ContainerDetail[]
): NetworkMapGraph {
  const networkById = new Map<string, DockerNetworkInfo>();
  const networkByName = new Map<string, DockerNetworkInfo>();

  const normalizedNetworks: DockerNetworkInfo[] = networks.map((net) => {
    const copy: DockerNetworkInfo = { ...net, containerIds: [...net.containerIds] };
    networkById.set(copy.id, copy);
    networkByName.set(copy.name, copy);
    return copy;
  });

  const edges: NetworkMapEdge[] = [];
  const summaries: ContainerSummary[] = [];

  for (const detail of containers) {
    const {
      command: _cmd,
      entrypoint: _entry,
      env: _env,
      labels: _labels,
      mounts: _mounts,
      networkDetails,
      ...summary
    } = detail;
    summaries.push({ ...summary, stats: { ...summary.stats } });

    const totalTraffic = detail.stats.netRxRateBps + detail.stats.netTxRateBps;
    const edgeCount = Math.max(1, networkDetails.length);

    for (const attachment of networkDetails) {
      const targetNet =
        networkById.get(attachment.networkId) ?? networkByName.get(attachment.networkName);
      if (!targetNet) continue;

      if (!targetNet.containerIds.includes(detail.id)) {
        targetNet.containerIds.push(detail.id);
      }

      edges.push({
        id: `${targetNet.id}::${detail.id}`,
        source: targetNet.id,
        target: detail.id,
        networkId: targetNet.id,
        networkName: targetNet.name,
        ipAddress: attachment.ipAddress,
        aliases: attachment.aliases,
        trafficBps: detail.state === 'running' ? Math.round(totalTraffic / edgeCount) : 0,
        active: detail.state === 'running',
      });
    }
  }

  const peerLinks = extractContainerPeerLinks(containers);

  return {
    dockerConnected,
    generatedAt: Date.now(),
    networks: normalizedNetworks,
    containers: summaries,
    edges,
    peerLinks,
  };
}
