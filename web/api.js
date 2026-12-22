// The web UI API client (spec §5, §6-3). The token lives only in this tab's sessionStorage and goes out as an
// `Authorization: Bearer` header on every request; no cookies are used (`credentials: 'omit'`).

const TOKEN_KEY = 'hcs.token';
const KIND_KEY = 'hcs.kind';

export const session = {
  get token() {
    return sessionStorage.getItem(TOKEN_KEY);
  },
  get kind() {
    return sessionStorage.getItem(KIND_KEY);
  },
  set(token, kind) {
    sessionStorage.setItem(TOKEN_KEY, token);
    sessionStorage.setItem(KIND_KEY, kind);
  },
  clear() {
    sessionStorage.removeItem(TOKEN_KEY);
    sessionStorage.removeItem(KIND_KEY);
  },
};

/** An API error with the problem+json `code` and HTTP status. */
export class ApiError extends Error {
  constructor(status, code, detail) {
    super(detail || code || `HTTP ${status}`);
    this.status = status;
    this.code = code;
  }
}

/** Calls `/ui/api<path>`. Returns `{ data, etag, status }`; throws `ApiError` on a non-2xx status. */
export async function api(path, { method = 'GET', body, headers = {}, token = session.token, text = false } = {}) {
  const init = { method, headers: { ...headers }, credentials: 'omit', cache: 'no-store' };
  if (token) init.headers.authorization = `Bearer ${token}`;
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`/ui/api${path}`, init);
  const etag = res.headers.get('etag');
  if (!res.ok) {
    let code;
    let detail;
    try {
      const problem = await res.json();
      code = problem.code;
      detail = problem.detail;
    } catch {
      // not problem+json
    }
    throw new ApiError(res.status, code, detail);
  }
  if (res.status === 204) return { data: null, etag, status: res.status };
  const data = text ? await res.text() : await res.json();
  return { data, etag, status: res.status };
}

/** Path segment helpers: UUIDs and refs are already URL-safe; file paths keep their `/`. */
export const itemPath = (repo, item, ref) => `/repos/${repo}/items/${item}${ref ? `@${encodeURIComponent(ref)}` : ''}`;
export const filePath = (path) => path.split('/').map(encodeURIComponent).join('/');
