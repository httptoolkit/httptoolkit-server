import type {
    Request as ExpressRequest,
    Response as ExpressResponse,
    NextFunction
} from 'express';
import { asErrorLike } from '@httptoolkit/util';

import { logError } from '../error-tracking';

/**
 * Logs API errors (reporting only server-side failures, not 4xx client errors) and
 * returns them to the client as `{ error: { code, message, stack } }` JSON.
 */
export function handleApiError(
    caughtError: unknown,
    req: Pick<ExpressRequest, 'path'>,
    res: ExpressResponse,
    next: NextFunction
) {
    const error = asErrorLike(caughtError);

    console.log(`Error handling request to ${req.path}: ${error.message ?? error}`);

    const status = (error.statusCode && error.statusCode >= 400 && error.statusCode < 600)
        ? error.statusCode
        : 500;

    if (status >= 500) logError(error);

    // Use default error handler if response started (kills the connection)
    if (res.headersSent) {
        // We defer because there seems to be some kind of partial response issue in some edge cases,
        // and calling next() early while a resopnse is pending would trigger exactly that.
        return setImmediate(() =>
            next(error)
        );
    }

    res.status(status).send({
        error: {
            code: error.code,
            message: error.message,
            stack: error.stack
        }
    });
}
