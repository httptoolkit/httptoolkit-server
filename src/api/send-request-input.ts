import { Readable, Transform, finished } from 'stream';
import type { Request } from 'express';
import { ErrorLike, StatusError } from '@httptoolkit/util';

import * as Client from '../client/client-types';

export const MAX_MULTIPART_SEND_SIZE = 1024 * 1024 * 1024;

export interface SendInput {
    request: Client.RequestDefinition;
    options: Client.RequestOptions;
}

/**
 * Parse the input to /client/send. This is either JSON, with buffers serialized as
 * base64, or multipart/form-data with JSON 'request' & 'options' parts plus an
 * optional binary 'body' file part.
 */
export async function readSendInput(req: Request): Promise<SendInput> {
    return req.is('multipart/form-data')
        ? readMultipartSendInput(req)
        : readJsonSendInput(req.body);
}

function readJsonSendInput(bodyData: unknown): SendInput {
    if (!isObject(bodyData)) {
        throw new StatusError(400, "No request definition or options provided");
    }

    const { request, options } = bodyData;
    if (!request) throw new StatusError(400, "No request definition provided");
    if (!options) throw new StatusError(400, "No request options provided");

    const requestDefinition = parseRequestDefinition(request);
    const rawBody = isObject(request) ? request.rawBody : undefined;
    if (!isUnsetOrValid(rawBody, isString)) throw invalidInput('request.rawBody', 'must be a base64 string');

    return {
        request: {
            ...requestDefinition,
            rawBody: Buffer.from(rawBody ?? '', 'base64')
        },
        options: parseRequestOptions(options)
    };
}

async function readMultipartSendInput(req: Request): Promise<SendInput> {
    const tooLargeError = new StatusError(413,
        `Request body exceeds the maximum size of ${MAX_MULTIPART_SEND_SIZE / 1024 / 1024 / 1024}GB`
    );

    if (Number(req.headers['content-length']) > MAX_MULTIPART_SEND_SIZE) throw tooLargeError;

    let receivedBytes = 0;
    const limitedBody = req.pipe(new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            receivedBytes += chunk.byteLength;
            if (receivedBytes > MAX_MULTIPART_SEND_SIZE) callback(tooLargeError);
            else callback(null, chunk);
        }
    }));

    // Propagate errors (so client disconnects don't hang):
    finished(req, (error) => {
        if (error) limitedBody.destroy(error);
    });

    let form: FormData;
    try {
        form = await new Response(Readable.toWeb(limitedBody), {
            headers: { 'content-type': req.headers['content-type'] ?? '' }
        }).formData();
    } catch (e) {
        if (receivedBytes > MAX_MULTIPART_SEND_SIZE) throw tooLargeError;
        throw new StatusError(400, `Could not parse multipart body: ${(e as ErrorLike).message}`);
    }

    const request = parseRequestDefinition(await readJsonFormPart(form, 'request'));
    const options = parseRequestOptions(await readJsonFormPart(form, 'options'));

    const body = form.get('body');
    if (typeof body === 'string') {
        throw new StatusError(400, "Multipart 'body' part must be sent as a file");
    }

    return {
        request: {
            ...request,
            rawBody: body ? Buffer.from(await body.arrayBuffer()) : Buffer.alloc(0)
        },
        options
    };
}

async function readJsonFormPart(form: FormData, name: string): Promise<unknown> {
    const part = form.get(name);
    if (part === null) throw new StatusError(400, `No multipart '${name}' part provided`);

    const text = typeof part === 'string' ? part : await part.text();

    try {
        return JSON.parse(text);
    } catch (e) {
        throw new StatusError(400, `Invalid JSON in multipart '${name}' part: ${(e as ErrorLike).message}`);
    }
}

type JsonObject = { [key: string]: unknown };

const isObject = (value: unknown): value is JsonObject =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === 'string';

const isStringArray = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(isString);

const isUnsetOrValid = <T>(value: unknown, check: (value: unknown) => value is T): value is T | undefined =>
    value === undefined || check(value);

const isRawHeaders = (value: unknown): value is Client.RawHeaders =>
    Array.isArray(value) && value.every((header) =>
        Array.isArray(header) && header.length === 2 && isString(header[0]) && isString(header[1])
    );

const isCertList = (value: unknown): value is Array<{ cert: string }> =>
    Array.isArray(value) && value.every((ca) => isObject(ca) && isString(ca.cert));

const isProxyCADefinitionList = (value: unknown): value is Array<{ cert: string } | { certPath: string }> =>
    Array.isArray(value) && value.every((ca) => isObject(ca) && (isString(ca.cert) || isString(ca.certPath)));

const isProxySetting = (value: unknown): value is Exclude<Client.ClientProxyConfig, unknown[] | undefined> => {
    if (!isObject(value)) return false;
    if (Client.RULE_PARAM_REF_KEY in value) return isString(value[Client.RULE_PARAM_REF_KEY]);

    return isString(value.proxyUrl) &&
        isUnsetOrValid(value.noProxy, isStringArray) &&
        isUnsetOrValid(value.trustedCAs, isProxyCADefinitionList) &&
        isUnsetOrValid(value.additionalTrustedCAs, isProxyCADefinitionList);
};

const isProxyConfig = (value: unknown): value is Client.ClientProxyConfig =>
    value === undefined ||
    isProxySetting(value) ||
    (Array.isArray(value) && value.every(isProxySetting));

const invalidInput = (field: string, problem: string) =>
    new StatusError(400, `Invalid send input: '${field}' ${problem}`);

function parseRequestDefinition(value: unknown): Omit<Client.RequestDefinition, 'rawBody'> {
    if (!isObject(value)) throw invalidInput('request', 'must be an object');

    const { method, url, headers } = value;
    if (!isString(method)) throw invalidInput('request.method', 'must be a string');
    if (!isString(url)) throw invalidInput('request.url', 'must be a string');
    if (!isRawHeaders(headers)) throw invalidInput('request.headers', 'must be a list of [name, value] string pairs');

    return { method, url, headers };
}

function parseRequestOptions(value: unknown): Client.RequestOptions {
    if (!isObject(value)) throw invalidInput('options', 'must be an object');

    const {
        ignoreHostHttpsErrors,
        additionalTrustedCAs,
        trustAdditionalCAs,
        clientCertificate,
        proxyConfig,
        lookupOptions,
        keyLogFile
    } = value;

    if (!isUnsetOrValid(ignoreHostHttpsErrors, (v): v is boolean | string[] =>
        typeof v === 'boolean' || isStringArray(v)
    )) {
        throw invalidInput('options.ignoreHostHttpsErrors', 'must be a boolean or a list of hostnames');
    }
    if (!isUnsetOrValid(additionalTrustedCAs, isCertList)) {
        throw invalidInput('options.additionalTrustedCAs', 'must be a list of { cert } objects');
    }
    if (!isUnsetOrValid(trustAdditionalCAs, isCertList)) {
        throw invalidInput('options.trustAdditionalCAs', 'must be a list of { cert } objects');
    }
    if (!isUnsetOrValid(clientCertificate, (v): v is { pfx: string, passphrase?: string } =>
        isObject(v) && isString(v.pfx) && isUnsetOrValid(v.passphrase, isString)
    )) {
        throw invalidInput('options.clientCertificate', 'must be a { pfx, passphrase? } object with a base64 pfx');
    }
    if (!isProxyConfig(proxyConfig)) {
        throw invalidInput('options.proxyConfig', 'must be a proxy setting or a list of proxy settings');
    }
    if (!isUnsetOrValid(lookupOptions, (v): v is { servers?: string[] } =>
        isObject(v) && isUnsetOrValid(v.servers, isStringArray)
    )) {
        throw invalidInput('options.lookupOptions', 'must be a { servers? } object');
    }
    if (!isUnsetOrValid(keyLogFile, isString)) {
        throw invalidInput('options.keyLogFile', 'must be a string');
    }

    return {
        ignoreHostHttpsErrors,
        additionalTrustedCAs,
        trustAdditionalCAs,
        clientCertificate: clientCertificate && {
            pfx: Buffer.from(clientCertificate.pfx, 'base64'),
            passphrase: clientCertificate.passphrase
        },
        proxyConfig,
        lookupOptions,
        keyLogFile
    };
}
