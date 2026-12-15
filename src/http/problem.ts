import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { ValidationError } from '../storage/errors.ts';

export const PROBLEM_JSON = 'application/problem+json';

/** An `application/problem+json` response (RFC 9457) with a stable `code`. */
export function problem(status: ContentfulStatusCode, code: string, detail?: string): Response {
  const body: Record<string, unknown> = { type: 'about:blank', title: STATUS_TITLES[status] ?? 'Error', status, code };
  if (detail !== undefined) body.detail = detail;
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': PROBLEM_JSON } });
}

/**
 * The one `404` body for "not found", "not permitted" and "authentication failed" alike (spec §5), so a
 * response never reveals whether a private target exists.
 */
export function notFound(): Response {
  return problem(404, 'not_found');
}

const STATUS_TITLES: Partial<Record<number, string>> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  412: 'Precondition Failed',
  413: 'Content Too Large',
  428: 'Precondition Required',
  500: 'Internal Server Error',
};

function statusOf(code: string): ContentfulStatusCode {
  if (code === 'not_found') return 404;
  if (code === 'precondition_required') return 428;
  if (code === 'precondition_failed') return 412;
  if (code === 'limit_exceeded') return 413;
  return 400;
}

/** Maps domain errors to problem responses; anything else is a `500` without internals. */
export function errorResponse(error: unknown): Response {
  if (error instanceof ValidationError) {
    // `not_found` never carries a message: it must look the same whether the target is missing or hidden.
    return error.code === 'not_found' ? notFound() : problem(statusOf(error.code), error.code, error.message);
  }
  return problem(500, 'internal_error');
}

export const onError = (error: Error, _c: Context): Response => errorResponse(error);
