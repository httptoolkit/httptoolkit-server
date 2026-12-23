import _ = require('lodash');
import * as net from 'net';
import Docker from 'dockerode';
import { Mutex } from 'async-mutex';
import { delay } from '@httptoolkit/util';

import { isImageAvailable } from './docker-commands';
import { isDockerAvailable } from './docker-interception-services';
import { waitForDockerStream } from './docker-utils';

const DOCKER_TUNNEL_IMAGE = "ghcr.io/httptoolkit/docker-socks-tunnel:v1.2.1";
const DOCKER_TUNNEL_LABEL = "tech.httptoolkit.docker.tunnel";

const getDockerTunnelContainerName = (proxyPort: number) =>
    `httptoolkit-docker-tunnel-${proxyPort}`;

const pullTunnelImage = (docker: Docker) =>
    docker.pull(DOCKER_TUNNEL_IMAGE)
    .then(stream => waitForDockerStream(docker, stream));

// Parallel mutation of a single Docker container's state is asking for trouble, so we use
// a simple lock over all operations (across all proxies, not per-proxy, just for simplicity/safety).
const containerMutex = new Mutex();

// Starts pulling the docker tunnel image, just to ensure it's available if we need it.
export async function prepareDockerTunnel() {
    if (!await isDockerAvailable()) return;

    await containerMutex.runExclusive(async () => {
        const docker = new Docker();
        if (await isImageAvailable(docker, DOCKER_TUNNEL_IMAGE)) return;
        else await pullTunnelImage(docker).catch(console.warn);
    });
}

// A map of proxy port (e.g. 8000) to the automatically mapped Docker tunnel port.
// Updated on every call to ensureDockerTunnelRunning(), e.g. async at every docker-proxy
// request, every network event & every container interception.
const portCache = new Map<number, number>();

// We use this to avoid duplicate ensureRunning calls - collapsing them instead into a single promise.
const ongoingEnsureTunnelRunningChecks: { [port: number]: Promise<number> | undefined } = {};

const getLocalTunnelPort = (container: Docker.ContainerInspectInfo) => {
    const mapping = _.find(container.NetworkSettings.Ports['1080/tcp'], ({ HostIp }) => HostIp === '127.0.0.1');
    return mapping ? parseInt(mapping.HostPort, 10) : undefined;
};

// Fully check that the container is created, up & running with a mapped port, recreating it
// if not, and return that port. This does *not* connect any networks, so most usage will
// need to connect up the networks with updateTunnelledNetworks afterwards.
export function ensureDockerTunnelRunning(proxyPort: number): Promise<number> {
    if (ongoingEnsureTunnelRunningChecks[proxyPort]) {
        return ongoingEnsureTunnelRunningChecks[proxyPort]!;
    }

    ongoingEnsureTunnelRunningChecks[proxyPort] = containerMutex.runExclusive(async () => {
        try {
            const port = await startTunnelIfRequired(proxyPort);
            portCache.set(proxyPort, port);
            return port;
        } catch (e) {
            // Whatever state we're in now, any previously cached port can't be trusted:
            portCache.delete(proxyPort);
            throw e;
        }
    }).finally(() => {
        // Clean up the promise, so that future calls to ensureRunning re-run this check.
        ongoingEnsureTunnelRunningChecks[proxyPort] = undefined;
    });

    return ongoingEnsureTunnelRunningChecks[proxyPort]!;
}

// Must only be called within the container mutex.
async function startTunnelIfRequired(proxyPort: number): Promise<number> {
    const docker = new Docker();

    const containerName = getDockerTunnelContainerName(proxyPort);
    let container = await docker.getContainer(containerName)
        .inspect().catch(() => undefined);

    if (container?.State.Paused) {
        // Paused containers are 'running', but unresponsive:
        await docker.getContainer(container.Id).unpause();
    }

    if (container?.State.Running && !getLocalTunnelPort(container)) {
        // This can happen if the networks of the container are changed manually, which
        // can lose some mappings. Remove it, so we recreate it from scratch:
        await docker.getContainer(container.Id).remove({ force: true }).catch((e) => {
            // Already removed, or removal already in progress (e.g. if it's shutting down):
            if (e.statusCode !== 404 && e.statusCode !== 409) throw e;
        });
        container = undefined;
    }

    if (!container) {
        // Make sure we have the image available (should've been pre-pulled, but just in case)
        if (!await docker.getImage(DOCKER_TUNNEL_IMAGE).inspect().catch(() => false)) {
            await pullTunnelImage(docker);
        }

        await docker.createContainer({
            name: containerName,
            Image: DOCKER_TUNNEL_IMAGE,
            Labels: {
                [DOCKER_TUNNEL_LABEL]: String(proxyPort)
            },
            HostConfig: {
                AutoRemove: true,
                PortBindings: {
                    '1080/tcp': [{
                        // Bind host-locally only: we don't want to let remote clients
                        // tunnel directly to any Docker container they like. Of course
                        // we expose HTTP access via the proxy, but that's at least
                        // fully visible & quite limited.
                        HostIp: '127.0.0.1'
                        // No port specified - Docker will choose any free port
                    }]
                }
            },
        });
        container = await docker.getContainer(containerName).inspect();
    }

    // Started in place if it already exists, to preserve any connected networks:
    if (!container.State.Running) {
        console.log("Starting Docker tunnel...");
        await docker.getContainer(container.Id).start();
        return waitForTunnelReady(docker, container.Id);
    }

    const localTunnelPort = getLocalTunnelPort(container);
    if (!localTunnelPort) {
        throw new Error("Docker tunnel is running without a mapped local port");
    }

    return localTunnelPort;
}

const TUNNEL_READY_TIMEOUT_MS = 5000;

// After startup, the port mapping may not be reported immediately, and the port may accept
// connections before the tunnel is reachable (e.g. Docker Desktop forwards host ports
// into its VM separately), so we wait for a working SOCKS handshake.
async function waitForTunnelReady(docker: Docker, containerId: string): Promise<number> {
    const deadline = Date.now() + TUNNEL_READY_TIMEOUT_MS;

    while (true) {
        const container = await docker.getContainer(containerId).inspect();
        if (!container.State.Running) {
            throw new Error("Docker tunnel stopped during startup");
        }

        const port = getLocalTunnelPort(container);
        if (port && await isSocksServerReady(port)) return port;

        if (Date.now() > deadline) {
            if (!port) throw new Error("Docker tunnel started without a mapped local port");

            // Best efforts: this might still work, or start working shortly.
            console.warn(`Docker tunnel on port ${port} did not complete a SOCKS handshake after startup`);
            return port;
        }

        await delay(25);
    }
}

function isSocksServerReady(port: number): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect({ host: '127.0.0.1', port });
        let response = Buffer.alloc(0);

        const finish = (result: boolean) => {
            socket.destroy();
            resolve(result);
        };

        socket.setTimeout(500, () => finish(false));
        socket.on('error', () => finish(false));
        socket.on('close', () => finish(false));
        socket.on('connect', () => {
            // SOCKS5 greeting, offering only the no-auth method:
            socket.write(Buffer.from([0x05, 0x01, 0x00]));
        });
        socket.on('data', (data) => {
            response = Buffer.concat([response, data]);
            if (response.length >= 2) {
                // SOCKS5 server accepting no-auth:
                finish(response[0] === 0x05 && response[1] === 0x00);
            }
        });
    });
}

export async function getDockerTunnelPort(proxyPort: number): Promise<number> {
    return portCache.get(proxyPort) ?? ensureDockerTunnelRunning(proxyPort);
}

// Update the containers network connections, bringing the tunnel up first if required.
export async function updateDockerTunnelledNetworks(
    proxyPort: number,
    interceptedNetworks: string[]
) {
    if (interceptedNetworks.length) {
        console.log(`Updating intercepted Docker networks to: ${interceptedNetworks.join(', ')}`);
    } else {
        console.log('No Docker networks contain intercepted containers');
    }

    const docker = new Docker();

    const defaultBridgeId = docker.listNetworks({
        filters: JSON.stringify({
            driver: ['bridge'],
            type: ['builtin']
        })
    }).then(([builtinBridge]) => builtinBridge?.Id);

    const containerName = getDockerTunnelContainerName(proxyPort);
    await ensureDockerTunnelRunning(proxyPort);

    await containerMutex.runExclusive(async () => {
        // Inspect() must happen inside the lock to avoid any possible races.
        const container = await docker.getContainer(containerName).inspect()
            .catch(() => undefined);

        if (!container) {
            // We ensured this before, so if it's now missing again then we're probably in
            // some race where the tunnel & other containers are being stopped en masse, or
            // some odd shutdown condition. Not the end of the world - just skip this update.
            return;
        }

        const expectedNetworks = _.uniq([
            ...interceptedNetworks,
            // We must always stay connected to the default bridge, to ensure that we
            // always have connectivity to the host via the default bridge gateway:
            await defaultBridgeId
        ]);

        const currentNetworks = Object.values(container.NetworkSettings.Networks)
            .map((network) => network.NetworkID);

        const missingNetworks = expectedNetworks
            .filter((network) => !currentNetworks.includes(network));

        const extraNetworks = currentNetworks
            .filter((network) => !expectedNetworks.includes(network));

        await Promise.all([
            ...missingNetworks.map(async (network) =>
                await docker.getNetwork(network)
                    .connect({ Container: container!.Id })
            ),
            ...extraNetworks.map(async (network) =>
                await docker.getNetwork(network)
                    .disconnect({ Container: container!.Id })
            ),
        ]);
    });
}

export async function stopDockerTunnel(proxyPort: number | 'all'): Promise<void> {
    const docker = new Docker();

    await containerMutex.runExclusive(async () => {
        if (proxyPort === 'all') portCache.clear();
        else portCache.delete(proxyPort);

        const containers = await docker.listContainers({
            all: true,
            filters: JSON.stringify({
                label: [
                    proxyPort === 'all'
                    ? DOCKER_TUNNEL_LABEL
                    : `${DOCKER_TUNNEL_LABEL}=${proxyPort}`
                ]
            })
        });

        await Promise.all(containers.map(async (containerData) => {
            const container = docker.getContainer(containerData.Id);
            await container.remove({ force: true }).catch(() => {});
        }));
    });
}