import * as _ from 'lodash';
import { spawn, execFile, ChildProcess } from 'child_process';
import * as https from 'https';
import * as path from 'path';

import { delay } from '@httptoolkit/util';
import * as request from 'request-promise-native';
import * as tmp from 'tmp';
import decompress from 'decompress';
import { expect } from 'chai';
import getGraphQL from 'graphql.js';
import fetch from 'node-fetch';

import { getRemote, getLocal } from 'mockttp';

async function setupServerPath() {
    if (!process.env.TEST_BUILT_TARBALL) {
        // By default, test the current folder code
        return path.join(__dirname, '..', '..', 'bin', 'run');
    }

    // If TEST_BUILT_TARBALL is set, test the latest built ready-to-go tarball:
    const tmpDir = tmp.dirSync({ prefix: 'name with spaces', unsafeCleanup: true }).name;
    const version: string = require(path.join('..', '..', 'package.json')).version;

    const channel = (version.split('-')[1] || '').split('.')[0];

    const tarballPath = path.join(
        __dirname,
        '..',
        '..',
        'build',
        'dist',
        `v${version}`,
        `${channel ? channel + '-' : ''}httptoolkit-server-v${version}-${process.platform}-${process.arch}.tar.gz`
    );

    console.log('Extracting built tarball to', tmpDir);
    await decompress(tarballPath, tmpDir);

    // Pretend this is being called by the real startup script,
    // so it acts like a proper prod build.
    process.env.HTTPTOOLKIT_SERVER_BINPATH = 'PROD-TEST';
    return path.join(tmpDir, 'httptoolkit-server', 'bin', 'run');
}

const buildGraphql = (
    url: string,
    // Pretend to be a browser on the real site:
    headers = { 'origin': 'https://app.httptoolkit.tech' }
) => getGraphQL(url, {
    asJSON: true,
    headers
});

const hasExited = (process: ChildProcess) => {
    return process.exitCode !== null ||
        process.signalCode !== null;
};

// Reports the TLS fingerprint of the client hello it received:
const FINGERPRINT_HOST = 'https://testserver.host';
const FINGERPRINT_PATH = '/tls/fingerprint';

// Check the fingerprint when sending a custom cipher list (should be custom fingerprint)
const getSeenFingerprint = async (url: string) => {
    const response = await fetch(url, {
        agent: new https.Agent({
            rejectUnauthorized: false, // Mockttp intercepts this with its own CA
            ciphers: 'ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:AES256-SHA'
        })
    });
    const { ja4 } = await response.json() as { ja4: string };
    return ja4;
};

describe('End-to-end server API test', function () {
    // Timeout needs to be long, as first test runs (e.g. in CI) generate
    // fresh certificates, which can take a little while.
    this.timeout(30000);

    let serverRunPath: string;
    let serverProcess: ChildProcess;
    let stdout = '';
    let stderr = '';

    beforeEach(async () => {
        serverRunPath = await setupServerPath();

        serverProcess = spawn(serverRunPath, ['start'], {
            stdio: 'pipe'
        });
        stdout = "";
        stderr = "";

        console.log('---');

        return new Promise((resolve, reject) => {
            serverProcess.stdout!.on('data', (d) => {
                if (d.includes('Server started')) resolve();
                stdout = stdout + d.toString();
                console.log(d.toString().trimEnd());
            });

            serverProcess.stderr!.on('data', (d) => {
                console.warn(d.toString());

                // Some internals still use url.parse, warns in v24+, ignore for now.
                if (d.toString().includes('DEP0169')) return;

                stderr = stderr + d.toString();
            });

            // Exit or error before our expected output means startup failed.
            serverProcess.on('close', reject);
            serverProcess.on('error', reject);
        });
    });

    afterEach(async () => {
        const killedPromise = new Promise<void>((resolve, reject) => {
            if (hasExited(serverProcess)) return resolve();

            serverProcess.on('exit', resolve);
            serverProcess.on('error', reject);
        });

        if (!hasExited(serverProcess)) {
            serverProcess.kill();
            await killedPromise;
        }

        expect(stderr).to.equal('');
    });

    it('starts and stops successfully', async () => {
        await delay(500);
        serverProcess.kill();

        expect(stderr).to.equal('');
        expect(stdout).to.contain('\nServer started');
    });

    it('starts a Mockttp server', async () => {
        const mockttp = getRemote({
            adminServerUrl: 'http://localhost:45456',
            client: {
                // Pretend to be a browser on the real site:
                headers: { origin: 'https://app.httptoolkit.tech' }
            }
        });
        await mockttp.start();
        await mockttp.forGet('https://google.com').thenReply(200, 'Mock response');

        process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
        const response = await request.get('https://google.com', { proxy: mockttp.url });
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;

        expect(response).to.equal('Mock response');
        await mockttp.stop();
    });

    it('exposes the version via GraphQL', async () => {
        const graphql = buildGraphql('http://localhost:45457/');

        const response = await graphql(`
            query getVersion {
                version
            }
        `)();

        expect(response.version).to.equal(require('../../package.json').version);
    });

    it('exposes the version via REST', async () => {
        const response = await fetch('http://localhost:45457/version', {
            headers: { 'origin': 'https://app.httptoolkit.tech' }
        });

        expect(response.ok).to.equal(true);
        const responseData = await response.json();

        expect(responseData).to.deep.equal({
            version: require('../../package.json').version
        });
    });

    it('rejects all requests with invalid origins', async () => {
        const graphql = buildGraphql('http://localhost:45457/', {
            origin: 'https://unknown.test'
        });

        const restWrongOriginResponse = await fetch('http://localhost:45457/version', {
            headers: { 'origin': 'https://unknown.test' }
        });

        const restNoOriginResponse = await fetch('http://localhost:45457/version', {
            headers: {}
        });

        expect(restWrongOriginResponse.status).to.equal(403);
        expect(restNoOriginResponse.status).to.equal(403);

        try {
            await graphql(`
                query getVersion {
                    version
                }
            `)();
            expect.fail('GraphQL request with invalid origin should fail');
        } catch (errorResponse: any) {
            // GraphQL.js handles errors weirdly, and just throws the response body. Oh well,
            // it's good enough to test this anyway:
            expect(errorResponse).to.deep.equal({
                error: { message: 'Invalid CORS headers' }
            });
        }
    });

    it('disables caching for all API responses', async () => {
        const origin = 'https://app.httptoolkit.tech';
        const responses = await Promise.all([
            fetch('http://localhost:45457/version', { headers: { origin } }),
            fetch('http://localhost:45457/config', { headers: { origin } }),
            fetch('http://localhost:45457/unknown-path', { headers: { origin } }),
            fetch('http://localhost:45457/', { headers: { origin } }), // GET to GQL -> 405
            fetch('http://localhost:45457/version', { headers: { origin: 'https://unknown.test' } }),
            fetch('http://localhost:45457/', {
                method: 'POST',
                headers: { origin, 'content-type': 'application/json' },
                body: JSON.stringify({ query: '{ version }' })
            })
        ]);

        expect(responses.map(r => r.status)).to.deep.equal([200, 200, 404, 405, 403, 200]);
        responses.forEach((response) => {
            expect(response.headers.get('cache-control')).to.equal('no-store');
            expect(response.headers.get('etag')).to.equal(null);
        });

        const preflightResponse = await fetch('http://localhost:45457/version', {
            method: 'OPTIONS',
            headers: {
                origin,
                'access-control-request-method': 'GET'
            }
        });
        expect(preflightResponse.status).to.equal(204);
        expect(preflightResponse.headers.get('access-control-max-age')).to.equal('86400');
        expect(preflightResponse.headers.get('cache-control')).to.equal(null);
    });

    it('exposes the system configuration via REST', async () => {
        const response = await fetch('http://localhost:45457/config?proxyPort=8000', {
            headers: { 'origin': 'https://app.httptoolkit.tech' }
        });

        expect(response.ok).to.equal(true);
        const responseData = await response.json();

        const { config } = responseData;
        expect(config.certificatePath).not.to.equal(undefined);
        expect(config.certificateContent).not.to.equal(undefined);
        expect(config.certificateFingerprint).not.to.equal(undefined);
        expect(Object.keys(config.networkInterfaces).length).to.be.greaterThan(0);
        expect(config.ruleParameterKeys).to.deep.equal([]);
        expect(config.dnsServers.length).to.equal(1);
    });

    it('exposes interceptors over GraphQL & REST', async function () {
        // Browser detection on a fresh machine (i.e. in CI) with many browsers
        // installed can take a couple of seconds. Give it one retry.
        this.retries(1);

        const graphql = buildGraphql('http://localhost:45457/');
        const gqlResponse = await graphql(`
            query getInterceptors($proxyPort: Int!) {
                interceptors {
                    id
                    version
                    isActive(proxyPort: $proxyPort)
                    isActivable
                }
            }
        `)({ proxyPort: 8000 });

        const restResponse = await (await fetch('http://localhost:45457/interceptors?proxyPort=8000', {
            headers: { 'origin': 'https://app.httptoolkit.tech' }
        })).json();

        // We drop metadata - much harder to assert against.
        restResponse.interceptors.forEach((interceptor: any) => {
            delete interceptor.metadata;
        });

        expect(gqlResponse).to.deep.equal(restResponse);

        const activable = (id: string, version = '1.0.0') => ({
            id,
            version,
            "isActivable": true,
            "isActive": false
        });

        const inactivable = (id: string, version = '1.0.0') => ({
            id,
            version,
            "isActivable": false,
            "isActive": false
        });

        expect(restResponse.interceptors).to.deep.equal([
            activable('fresh-chrome'),
            activable('existing-chrome'),
            inactivable('fresh-chrome-beta'),
            inactivable('fresh-chrome-dev'),
            inactivable('fresh-chrome-canary'),
            inactivable('fresh-chromium'),
            inactivable('existing-chromium'),
            inactivable('fresh-chromium-dev'),
            inactivable('fresh-edge'),
            inactivable('fresh-edge-beta'),
            inactivable('fresh-edge-dev'),
            inactivable('fresh-edge-canary'),
            inactivable('fresh-opera', '1.0.3'),
            inactivable('fresh-brave'),
            inactivable('fresh-helium'),
            activable('fresh-firefox', '1.2.0'),
            inactivable('fresh-firefox-dev', '1.2.0'),
            inactivable('fresh-firefox-nightly', '1.2.0'),
            inactivable('fresh-ladybird'),
            activable('fresh-terminal'),
            activable('existing-terminal'),
            activable('electron', '1.0.1'),
            inactivable('android-adb'),
            inactivable('android-frida'),
            inactivable('ios-frida'),
            activable('attach-jvm', '1.0.1'),
            activable('docker-attach')
        ]);
    });

    it("allows activating interceptors via REST API", async () => {
        const response = await fetch('http://localhost:45457/interceptors/existing-terminal/activate/8000', {
            method: 'POST',
            headers: { 'origin': 'https://app.httptoolkit.tech' }
        });

        expect(response.ok).to.equal(true);
        const responseData = await response.json();
        expect(responseData).to.deep.equal({
            "result": {
                "metadata": {
                    "commands": {
                        "Bash": {
                            "command": "eval \"$(curl -sS localhost:8001/setup)\"",
                            "description": "Bash-compatible"
                        },
                        "Fish": {
                            "command": "curl -sS localhost:8001/fish-setup | source",
                            "description": "Fish"
                        },
                        "Powershell": {
                            "command": "Invoke-Expression (Invoke-WebRequest http://localhost:8001/ps-setup).Content",
                            "description": "Powershell"
                        }
                    },
                    "port": 8001
                },
                "success": true
            }
        });
    });

    describe("ctl command", () => {

        function runCtl(...args: string[]): Promise<{ stdout: string; stderr: string; exitCode: number }> {
            return new Promise((resolve) => {
                execFile(serverRunPath, ['ctl', ...args], {
                    timeout: 10000
                }, (error, stdout, stderr) => {
                    const result = {
                        stdout: stdout.toString(),
                        stderr: stderr.toString(),
                        exitCode: error ? (error as any).code ?? 1 : 0
                    };
                    if (result.stderr) console.warn(`[ctl ${args.join(' ')}] stderr: ${result.stderr}`);
                    resolve(result);
                });
            });
        }

        it("shows help with --help", async () => {
            const result = await runCtl('--help');
            expect(result.stdout).to.contain('HTTP Toolkit Remote Control');
            expect(result.stdout).to.contain('httptoolkit-ctl');
            expect(result.exitCode).to.equal(0);
        });

        it("shows help with 'help' subcommand", async () => {
            const result = await runCtl('help');
            expect(result.stdout).to.contain('HTTP Toolkit Remote Control');
            expect(result.exitCode).to.equal(0);
        });

        it("returns status from a running server", async () => {
            const result = await runCtl('status');
            const status = JSON.parse(result.stdout.trim());
            expect(status.running).to.equal(true);
            expect(status.ready).to.equal(false); // No UI connected
            expect(result.exitCode).to.equal(0);
        });
    });

    describe("mcp command", () => {

        it("responds to an initialize request", async function () {
            this.timeout(10000);

            const mcpProcess = spawn(serverRunPath, ['mcp'], {
                stdio: ['pipe', 'pipe', 'pipe']
            });

            let mcpStderr = '';
            mcpProcess.stderr!.on('data', (d) => { mcpStderr += d.toString(); });
            mcpProcess.on('exit', (code) => {
                if (mcpStderr) console.warn(`[mcp] stderr: ${mcpStderr}`);
                if (code !== null && code !== 0) console.warn(`[mcp] exited with code ${code}`);
            });

            const initMessage = JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                    protocolVersion: '2024-11-05',
                    capabilities: {},
                    clientInfo: { name: 'test', version: '1.0' }
                }
            });

            const responsePromise = new Promise<string>((resolve, reject) => {
                let data = '';
                mcpProcess.stdout!.on('data', (chunk) => {
                    data += chunk.toString();
                    // MCP responses are newline-delimited JSON
                    if (data.includes('\n')) resolve(data);
                });
                mcpProcess.on('error', reject);
                setTimeout(() => reject(new Error('MCP response timeout')), 5000);
            });

            mcpProcess.stdin!.write(initMessage + '\n');

            try {
                const raw = await responsePromise;
                const response = JSON.parse(raw.trim());
                expect(response.jsonrpc).to.equal('2.0');
                expect(response.id).to.equal(1);
                expect(response.result).to.have.property('protocolVersion');
                expect(response.result).to.have.property('serverInfo');
                expect(response.result.serverInfo.name).to.equal('httptoolkit');
            } finally {
                mcpProcess.kill();
            }
        });
    });

    describe("client API", () => {
        const mockServer = getLocal();

        beforeEach(() => mockServer.start());
        afterEach(() => mockServer.stop());

        it("can send HTTP requests", async () => {
            await mockServer.forAnyRequest().thenCallback(async (request) => {
                expect(request.method).to.equal('POST');
                expect(request.url).to.equal(`http://localhost:${mockServer.port}/abc?def`);
                expect(request.rawHeaders).to.deep.equal([
                    ['host', `localhost:${mockServer.port}`],
                    ['content-length', '12'],
                    ['TEST-header', 'Value']
                ]);
                expect(await request.body.getText()).to.equal('Request body');

                return {
                    statusCode: 200,
                    statusMessage: 'Custom status message',
                    headers: { 'custom-HEADER': 'custom-VALUE' },
                    rawBody: Buffer.from('Mock response body')
                };
            });

            const apiResponse = await fetch('http://localhost:45457/client/send', {
                method: 'POST',
                headers: {
                    'origin': 'https://app.httptoolkit.tech',
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    request: {
                        method: 'POST',
                        url: mockServer.urlFor('/abc?def'),
                        headers: [
                            ['host', `localhost:${mockServer.port}`],
                            ['content-length', '12'],
                            ['TEST-header', 'Value'],
                        ],
                        rawBody: Buffer.from('Request body').toString('base64')
                    },
                    options: {}
                })
            });

            expect(apiResponse.status).to.equal(200);
            expect(apiResponse.headers.get('cache-control')).to.equal('no-store');

            const apiResponseBody = await apiResponse.text();
            const responseEvents = apiResponseBody
                .split('\n')
                .filter(l => l.trim().length)
                .map(l => JSON.parse(l));

            expect(responseEvents.length).to.equal(4);
            expect(_.omit(responseEvents[0], 'timestamp', 'startTime')).to.deep.equal({
                type: 'request-start'
            });
            expect(_.omit(responseEvents[1], 'timestamp')).to.deep.equal({
                type: 'response-head',
                statusCode: 200,
                statusMessage: 'Custom status message',
                headers: [
                    ['custom-HEADER', 'custom-VALUE']
                ]
            });

            expect(responseEvents[2].type).equal('response-body-part');
            expect(
                Buffer.from(responseEvents[2].rawBody, 'base64').toString('utf8')
            ).to.equal('Mock response body');


            expect(_.omit(responseEvents[3], 'timestamp')).to.deep.equal({ type: 'response-end' });
        });

        const sendMultipart = (form: FormData) => globalThis.fetch('http://localhost:45457/client/send', {
            method: 'POST',
            headers: { 'origin': 'https://app.httptoolkit.tech' },
            body: form
        });

        const buildSendForm = (parts: { request?: unknown, options?: unknown, body?: Blob | string }) => {
            const form = new FormData();
            if (parts.request !== undefined) form.append('request', JSON.stringify(parts.request));
            if (parts.options !== undefined) form.append('options', JSON.stringify(parts.options));
            if (parts.body !== undefined) form.append('body', parts.body);
            return form;
        };

        const readEvents = async (response: Response) => (await response.text())
            .split('\n')
            .filter(l => l.trim().length)
            .map(l => JSON.parse(l));

        it("can send large binary request bodies via multipart", async () => {
            const requestBody = Buffer.alloc(5 * 1024 * 1024);
            for (let i = 0; i < requestBody.length; i++) requestBody[i] = i % 256;

            // Replying without reading the body would cut off the upload
            const endpoint = await mockServer.forPost('/upload').thenCallback(async (request) => {
                await request.body.getDecodedBuffer();
                return { statusCode: 200, body: 'Uploaded' };
            });

            const apiResponse = await sendMultipart(buildSendForm({
                request: {
                    method: 'POST',
                    url: mockServer.urlFor('/upload'),
                    headers: [
                        ['host', `localhost:${mockServer.port}`],
                        ['content-length', requestBody.length.toString()]
                    ]
                },
                options: {},
                body: new Blob([requestBody])
            }));

            expect(apiResponse.status).to.equal(200);
            const responseEvents = await readEvents(apiResponse);
            expect(responseEvents.map(e => e.type)).to.deep.equal([
                'request-start', 'response-head', 'response-body-part', 'response-end'
            ]);
            expect(responseEvents[1].statusCode).to.equal(200);

            const seenRequests = await endpoint.getSeenRequests();
            expect(seenRequests.length).to.equal(1);
            const seenBody = await seenRequests[0].body.getDecodedBuffer();
            expect(seenBody!.equals(requestBody)).to.equal(true);
        });

        it("sends an empty body if the multipart body part is omitted", async () => {
            const endpoint = await mockServer.forGet('/no-body').thenReply(204);

            const apiResponse = await sendMultipart(buildSendForm({
                request: {
                    method: 'GET',
                    url: mockServer.urlFor('/no-body'),
                    headers: [['host', `localhost:${mockServer.port}`]]
                },
                options: {}
            }));

            expect(apiResponse.status).to.equal(200);
            const responseEvents = await readEvents(apiResponse);
            expect(responseEvents[1].statusCode).to.equal(204);

            const seenRequests = await endpoint.getSeenRequests();
            expect(seenRequests.length).to.equal(1);
            expect(seenRequests[0].body.buffer.byteLength).to.equal(0);
        });

        it("rejects invalid multipart send requests with JSON errors", async () => {
            const validRequest = { method: 'GET', url: mockServer.urlFor('/'), headers: [] };

            const malformedResponse = await globalThis.fetch('http://localhost:45457/client/send', {
                method: 'POST',
                headers: {
                    'origin': 'https://app.httptoolkit.tech',
                    'content-type': 'multipart/form-data; boundary=abc'
                },
                body: 'not really multipart'
            });

            const invalidResponses = [
                malformedResponse,
                await sendMultipart(buildSendForm({ options: {} })),
                await sendMultipart(buildSendForm({ request: validRequest })),
                await sendMultipart(buildSendForm({ request: validRequest, options: 'invalid' })),
                await sendMultipart((() => {
                    const form = buildSendForm({ options: {} });
                    form.append('request', '{ invalid json');
                    return form;
                })()),
                await sendMultipart(buildSendForm({ request: validRequest, options: {}, body: 'not a file' }))
            ];

            for (const response of invalidResponses) {
                expect(response.status).to.equal(400);
                const body = await response.json() as { error: { message: string } };
                expect(body.error.message).to.be.a('string').and.not.equal('');
            }
        });

        it("allows multipart preflight requests", async () => {
            const preflightResponse = await globalThis.fetch('http://localhost:45457/client/send', {
                method: 'OPTIONS',
                headers: {
                    'origin': 'https://app.httptoolkit.tech',
                    'access-control-request-method': 'POST',
                    'access-control-request-headers': 'authorization,content-type'
                }
            });

            expect(preflightResponse.status).to.equal(204);
            expect(preflightResponse.headers.get('access-control-allow-origin'))
                .to.equal('https://app.httptoolkit.tech');
            expect(preflightResponse.headers.get('access-control-allow-methods')).to.include('POST');
            expect(preflightResponse.headers.get('access-control-allow-headers'))
                .to.equal('authorization,content-type');
        });

        it("accepts JSON send requests beyond the default JSON size limit", async () => {
            const requestBody = Buffer.alloc(1024 * 1024, 1);
            const endpoint = await mockServer.forPost('/json-upload').thenCallback(async (request) => {
                await request.body.getDecodedBuffer();
                return { statusCode: 200 };
            });

            const apiResponse = await globalThis.fetch('http://localhost:45457/client/send', {
                method: 'POST',
                headers: {
                    'origin': 'https://app.httptoolkit.tech',
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    request: {
                        method: 'POST',
                        url: mockServer.urlFor('/json-upload'),
                        headers: [
                            ['host', `localhost:${mockServer.port}`],
                            ['content-length', requestBody.length.toString()]
                        ],
                        rawBody: requestBody.toString('base64')
                    },
                    options: {}
                })
            });

            expect(apiResponse.status).to.equal(200);
            const responseEvents = await readEvents(apiResponse);
            expect(responseEvents[1].statusCode).to.equal(200);

            const seenRequests = await endpoint.getSeenRequests();
            const seenBody = await seenRequests[0].body.getDecodedBuffer();
            expect(seenBody!.equals(requestBody)).to.equal(true);
        });

        it("returns JSON errors for oversized JSON bodies", async () => {
            const apiResponse = await globalThis.fetch('http://localhost:45457/client/send', {
                method: 'POST',
                headers: {
                    'origin': 'https://app.httptoolkit.tech',
                    'content-type': 'application/json'
                },
                body: JSON.stringify({
                    request: { rawBody: 'a'.repeat(101 * 1024 * 1024) },
                    options: {}
                })
            });

            expect(apiResponse.status).to.equal(413);
            const body = await apiResponse.json() as { error: { message: string } };
            expect(body.error.message).to.equal('request entity too large');
        });
    })

    // This verifies that tls-impersonate (bundled native module) is working correctly: 
    describe('mirroring TLS fingerprints upstream', () => {

        const mockttp = getRemote({
            adminServerUrl: 'http://localhost:45456',
            client: {
                // Pretend to be a browser on the real site:
                headers: { origin: 'https://app.httptoolkit.tech' }
            }
        });

        beforeEach(() => mockttp.start());
        afterEach(() => mockttp.stop());

        const getUpstreamFingerprint = async (mirrorTlsFingerprint: boolean) => {
            await mockttp.forAnyRequest().thenForwardTo(FINGERPRINT_HOST, { mirrorTlsFingerprint });
            return getSeenFingerprint(
                mockttp.url.replace('http:', 'https:') + FINGERPRINT_PATH
            );
        };

        it('reproduces our fingerprint upstream', async () => {
            expect(await getUpstreamFingerprint(true)).to.equal(
                await getSeenFingerprint(FINGERPRINT_HOST + FINGERPRINT_PATH),
                "Upstream JA4 should match our own - if it doesn't, the tls-impersonate " +
                'native module is probably missing from this build'
            );
        });

        it('sends its own fingerprint when mirroring is off', async () => {
            // Confirms the test above can't pass for trivial reasons:
            expect(await getUpstreamFingerprint(false)).not.to.equal(
                await getSeenFingerprint(FINGERPRINT_HOST + FINGERPRINT_PATH)
            );
        });

    });

});