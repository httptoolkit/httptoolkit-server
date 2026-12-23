import * as http from 'http';
import { AddressInfo } from 'net';
import express from 'express';
import { expect } from 'chai';

import { readSendInput, SendInput, MAX_MULTIPART_SEND_SIZE } from '../../src/api/send-request-input';
import { handleApiError } from '../../src/api/api-errors';

describe("Send request input parsing", () => {

    let server: http.Server;
    let url: string;
    let parsedInput: SendInput | undefined;
    let lastParse: Promise<SendInput> | undefined;

    beforeEach(async () => {
        parsedInput = undefined;
        lastParse = undefined;

        const app = express();
        app.use(express.json());
        app.post('/send', async (req, res, next) => {
            try {
                lastParse = readSendInput(req);
                parsedInput = await lastParse;
                res.status(204).end();
            } catch (e) {
                handleApiError(e, req, res, next);
            }
        });
        app.post('/throw', () => { throw new Error('Unexpected failure'); });
        app.use(handleApiError);

        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(() => new Promise((resolve) => server.close(resolve)));

    const validRequest = {
        method: 'POST',
        url: 'https://example.test/',
        headers: [['content-type', 'application/octet-stream']]
    };

    const sendJson = (body: unknown) => fetch(`${url}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
    });

    const sendMultipart = (parts: { [name: string]: string | Blob }) => {
        const form = new FormData();
        for (const [name, value] of Object.entries(parts)) form.append(name, value);
        return fetch(`${url}/send`, { method: 'POST', body: form });
    };

    const expectError = async (response: Response, status: number, message: string | RegExp) => {
        expect(response.status).to.equal(status);
        const body = await response.json() as { error: { message: string } };
        if (typeof message === 'string') expect(body.error.message).to.equal(message);
        else expect(body.error.message).to.match(message);
    };

    it("parses JSON input, decoding base64 buffers", async () => {
        const response = await sendJson({
            request: { ...validRequest, rawBody: Buffer.from('hello').toString('base64') },
            options: {
                ignoreHostHttpsErrors: ['example.test'],
                clientCertificate: { pfx: Buffer.from('cert data').toString('base64'), passphrase: 'pw' },
                proxyConfig: [{ proxyUrl: 'http://proxy.test:8080', noProxy: ['localhost'] }]
            }
        });

        expect(response.status).to.equal(204);
        expect(parsedInput!.request.method).to.equal('POST');
        expect(parsedInput!.request.headers).to.deep.equal(validRequest.headers);
        expect(Buffer.from(parsedInput!.request.rawBody!).toString()).to.equal('hello');
        expect(parsedInput!.options.ignoreHostHttpsErrors).to.deep.equal(['example.test']);
        expect(parsedInput!.options.clientCertificate!.pfx.toString()).to.equal('cert data');
        expect(parsedInput!.options.clientCertificate!.passphrase).to.equal('pw');
        expect(parsedInput!.options.proxyConfig).to.deep.equal([
            { proxyUrl: 'http://proxy.test:8080', noProxy: ['localhost'] }
        ]);
    });

    it("parses multipart input with a raw binary body", async () => {
        const body = Buffer.from([0, 1, 2, 255, 254, 0x0d, 0x0a, 0x2d, 0x2d]);

        const response = await sendMultipart({
            request: JSON.stringify(validRequest),
            options: JSON.stringify({ lookupOptions: { servers: ['1.1.1.1'] }, unknownOption: true }),
            body: new Blob([body])
        });

        expect(response.status).to.equal(204);
        expect(parsedInput!.request.url).to.equal(validRequest.url);
        expect(Buffer.from(parsedInput!.request.rawBody!).equals(body)).to.equal(true);
        expect(parsedInput!.options.lookupOptions).to.deep.equal({ servers: ['1.1.1.1'] });
        expect(parsedInput!.options).not.to.have.property('unknownOption');
    });

    it("accepts multipart JSON parts sent as files", async () => {
        const response = await sendMultipart({
            request: new Blob([JSON.stringify(validRequest)]),
            options: new Blob(['{}'])
        });

        expect(response.status).to.equal(204);
        expect(parsedInput!.request.rawBody!.byteLength).to.equal(0);
    });

    it("rejects JSON input with invalid fields", async () => {
        await expectError(await sendJson({ request: 'GET /', options: {} }),
            400, "Invalid send input: 'request' must be an object");
        await expectError(await sendJson({ request: { ...validRequest, headers: [['a']] }, options: {} }),
            400, /'request.headers'/);
        await expectError(await sendJson({ request: { ...validRequest, rawBody: 123 }, options: {} }),
            400, /'request.rawBody'/);
        await expectError(await sendJson({ request: validRequest, options: [] }),
            400, "Invalid send input: 'options' must be an object");
        await expectError(await sendJson({ request: validRequest, options: { clientCertificate: {} } }),
            400, /'options.clientCertificate'/);
        await expectError(await sendJson({ request: validRequest, options: { proxyConfig: [{ noProxy: [] }] } }),
            400, /'options.proxyConfig'/);
    });

    it("rejects multipart input with invalid parts", async () => {
        await expectError(await sendMultipart({ request: '[]', options: '{}' }),
            400, "Invalid send input: 'request' must be an object");
        await expectError(await sendMultipart({ request: JSON.stringify(validRequest), options: '{ bad' }),
            400, /^Invalid JSON in multipart 'options' part/);
        await expectError(await sendMultipart({ options: '{}' }),
            400, "No multipart 'request' part provided");
        await expectError(await sendMultipart({ request: JSON.stringify(validRequest), options: '{}', body: 'text' }),
            400, "Multipart 'body' part must be sent as a file");
    });

    it("rejects multipart bodies declared larger than the size limit", async () => {
        const response = await new Promise<{ status: number, body: string }>((resolve, reject) => {
            const req = http.request(`${url}/send`, {
                method: 'POST',
                headers: {
                    'content-type': 'multipart/form-data; boundary=abc',
                    'content-length': MAX_MULTIPART_SEND_SIZE + 1
                }
            }, (res) => {
                let body = '';
                res.on('data', (d) => body += d);
                res.on('end', () => {
                    resolve({ status: res.statusCode!, body });
                    req.destroy();
                });
            });
            req.on('error', reject);
            req.write('--abc\r\n');
        });

        expect(response.status).to.equal(413);
        expect(JSON.parse(response.body).error.message).to.equal(
            'Request body exceeds the maximum size of 1GB'
        );
    });

    for (const framing of ['content-length', 'chunked'] as const) {
        it(`stops parsing if the client disconnects mid-upload (${framing})`, async () => {
            const req = http.request(`${url}/send`, {
                method: 'POST',
                headers: {
                    'content-type': 'multipart/form-data; boundary=abc',
                    ...(framing === 'content-length'
                        ? { 'content-length': 10 * 1024 * 1024 }
                        : { 'transfer-encoding': 'chunked' }
                    )
                }
            });
            req.on('error', () => {});
            req.write('--abc\r\nContent-Disposition: form-data; name="body"; filename="blob"\r\n\r\n');
            req.write(Buffer.alloc(1024 * 1024));

            while (!lastParse) await new Promise((resolve) => setTimeout(resolve, 10));
            req.destroy();

            const outcome = await Promise.race([
                lastParse.then(() => 'resolved', (e: Error) => `rejected: ${e.message}`),
                new Promise((resolve) => setTimeout(() => resolve('still pending'), 1000))
            ]);
            expect(outcome).to.match(/^rejected: /);
        });
    }

    it("returns unexpected errors as JSON 500s, and reports them", async () => {
        const originalWarn = console.warn;
        const warnings: unknown[] = [];
        console.warn = (warning: unknown) => warnings.push(warning);
        const originalLog = console.log;
        console.log = () => {};

        try {
            await expectError(await fetch(`${url}/throw`, { method: 'POST' }), 500, 'Unexpected failure');
            expect(warnings.length).to.equal(1);

            await expectError(await sendJson({ request: 'invalid', options: {} }), 400, /'request'/);
            expect(warnings.length).to.equal(1);
        } finally {
            console.warn = originalWarn;
            console.log = originalLog;
        }
    });
});
