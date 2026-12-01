const MAX_SKETCH = 5 * 1024 * 1024;
const MAX_CHECKOUT = 8 * (32 * 1024 + 4096);
const JSON_TYPE = 'application/json';
const UTF8 = new TextEncoder();
const IMAGES = ['application/octet-stream', 'image/png', 'image/jpeg', 'image/webp'];
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const BEARER = /^Bearer [A-Za-z0-9._~-]{20,16384}$/i;
const ARTIFACT = '(?:blend|vrm|omoba_glb|turnaround|recipe|import_manifest|validation_report)';
const PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };

interface Operation {
  limit: number;
  mediaTypes?: readonly string[];
  idempotent?: true;
}

const ENDPOINTS: ReadonlyArray<readonly [string, RegExp, Operation]> = [
  ['GET', /^(?:catalog|checkouts|checkouts\/inv-[a-f0-9]{32}|jobs\/job-[a-f0-9]{32})$/, { limit: 0 }],
  ['GET', new RegExp(`^jobs/job-[a-f0-9]{32}/artifacts/${ARTIFACT}$`), { limit: 0 }],
  ['POST', /^uploads$/, { limit: MAX_SKETCH, mediaTypes: IMAGES }],
  ['POST', /^checkouts$/, { limit: MAX_CHECKOUT, mediaTypes: [JSON_TYPE], idempotent: true }],
  ['POST', /^checkouts\/inv-[a-f0-9]{32}\/payment-proofs$/, { limit: 1024, mediaTypes: [JSON_TYPE] }],
  ['POST', /^jobs\/job-[a-f0-9]{32}\/cancel$/, { limit: 0 }],
];

class ProxyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function serviceOrigin(value: string | undefined): string {
  const url = new URL(value ?? '');
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if (
    (!loopback && url.protocol !== 'https:') ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Expected an HTTPS service origin or loopback HTTP');
  }
  return url.origin;
}

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

async function settings(env: Readonly<Record<string, string | undefined>>) {
  const id = env.AVATAR_STUDIO_ASSERTION_KEY_ID ?? '';
  const encoded = env.AVATAR_STUDIO_ASSERTION_KEY ?? '';
  const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));
  if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || bytes.length < 32 || base64Url(bytes) !== encoded) {
    throw new Error('Invalid Avatar Pipeline assertion credentials');
  }
  return {
    id,
    key: await crypto.subtle.importKey('raw', bytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    registry: serviceOrigin(env.AVATAR_STUDIO_REGISTRY_ORIGIN),
    pipeline: serviceOrigin(env.AVATAR_PIPELINE_ORIGIN),
  };
}

function errorResponse(status: number, code: string) {
  const headers: Record<string, string> = { ...PRIVATE_HEADERS };
  if (status === 401) headers['WWW-Authenticate'] = 'Bearer';
  return Response.json({ error: { code } }, { status, headers });
}

async function readBounded(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
  error: ProxyError,
): Promise<ArrayBuffer> {
  if (!stream) return new ArrayBuffer(0);
  const reader = stream.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        throw error;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

function mediaType(contentType: string): string {
  const [type = ''] = contentType.split(';', 1);
  return type.trim().toLowerCase();
}

async function jsonObject(response: Response, unavailable: ProxyError): Promise<Record<string, unknown>> {
  if (mediaType(response.headers.get('Content-Type') ?? '') !== JSON_TYPE) {
    void response.body?.cancel().catch(() => {});
    throw unavailable;
  }
  try {
    const bytes = await readBounded(response.body, 16 * 1024, unavailable);
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    throw unavailable;
  }
  throw unavailable;
}

async function verifyAccount(
  request: Request,
  registry: string,
  session: string,
  fetcher: typeof fetch,
): Promise<string> {
  const unavailable = new ProxyError(502, 'studio_session_unavailable');
  let response: Response;
  try {
    response = await fetcher(`${registry}/v1/studio/session`, {
      headers: { Authorization: session, Accept: JSON_TYPE },
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5_000)]),
    });
  } catch {
    throw unavailable;
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) throw new ProxyError(401, 'authentication_required');
    throw unavailable;
  }
  const { user } = await jsonObject(response, unavailable);
  const account = user && typeof user === 'object' && 'id' in user ? user.id : undefined;
  if (typeof account !== 'string' || !UUID.test(account)) throw unavailable;
  return account;
}

async function assertion(
  config: Awaited<ReturnType<typeof settings>>,
  account: string,
  method: string,
  target: string,
  body: ArrayBuffer,
  idempotencyKey: string | null,
) {
  const encode = (value: object) => base64Url(UTF8.encode(JSON.stringify(value)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
  const issuedAt = Math.floor(Date.now() / 1000);
  const head = encode({ alg: 'HS256', typ: 'ekza-avatar-request+jwt', kid: config.id });
  const claims = encode({
    iss: 'ekza-studio',
    aud: 'ekza-avatar-pipeline',
    sub: account,
    iat: issuedAt,
    exp: issuedAt + 45,
    method,
    target,
    body_sha256: Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''),
    idempotency_key: idempotencyKey,
  });
  const signed = `${head}.${claims}`;
  const signature = await crypto.subtle.sign('HMAC', config.key, UTF8.encode(signed));
  return `${signed}.${base64Url(new Uint8Array(signature))}`;
}

export function createAvatarCheckoutProxy(
  env: Readonly<Record<string, string | undefined>>,
  fetcher: typeof fetch = fetch,
) {
  return async (request: Request): Promise<Response> => {
    if (env.AVATAR_CHECKOUT_ENABLED !== '1') return errorResponse(404, 'avatar_checkout_disabled');
    const url = new URL(request.url);
    const path = url.pathname.slice('/api/avatar/'.length);
    const operation = ENDPOINTS.find(([method, pattern]) => request.method === method && pattern.test(path))?.[2];
    if (!url.pathname.startsWith('/api/avatar/') || !operation || url.search) {
      return errorResponse(404, 'avatar_route_not_found');
    }
    const session = request.headers.get('Authorization') ?? '';
    if (!BEARER.test(session)) return errorResponse(401, 'authentication_required');

    let config: Awaited<ReturnType<typeof settings>>;
    try {
      config = await settings(env);
    } catch {
      return errorResponse(503, 'avatar_checkout_unavailable');
    }

    try {
      const length = request.headers.get('Content-Length');
      if (length !== null && !/^\d{1,12}$/.test(length)) throw new ProxyError(400, 'invalid_request_headers');
      const tooLarge = new ProxyError(413, 'request_too_large');
      if (length !== null && Number(length) > operation.limit) throw tooLarge;
      const encoding = request.headers.get('Content-Encoding');
      const contentType = request.headers.get('Content-Type') ?? '';
      if (
        (encoding && encoding !== 'identity') ||
        (operation.mediaTypes && !operation.mediaTypes.includes(mediaType(contentType)))
      ) {
        throw new ProxyError(415, 'unsupported_media_type');
      }
      const key = request.headers.get('Idempotency-Key');
      if (operation.idempotent && !/^[A-Za-z0-9._:-]{8,128}$/.test(key ?? '')) {
        throw new ProxyError(422, 'invalid_checkout');
      }
      if (key !== null && !operation.idempotent) throw new ProxyError(400, 'invalid_request_headers');

      const account = await verifyAccount(request, config.registry, session, fetcher);
      const body = await readBounded(request.body, operation.limit, tooLarge);
      const target = `/v1/${path}`;
      const headers = new Headers({
        Authorization: `Bearer ${await assertion(config, account, request.method, target, body, key)}`,
        'Accept-Encoding': 'identity',
      });
      if (key !== null) headers.set('Idempotency-Key', key);
      if (operation.mediaTypes) headers.set('Content-Type', contentType);
      const response = await fetcher(`${config.pipeline}${target}`, {
        method: request.method,
        headers,
        redirect: 'error',
        cache: 'no-store',
        ...(request.method === 'POST' ? { body } : {}),
        signal: AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]),
      });
      const passthrough = new Headers(PRIVATE_HEADERS);
      for (const header of ['Retry-After', 'X-Request-ID']) {
        const value = response.headers.get(header);
        if (value !== null) passthrough.set(header, value);
      }
      if (!response.ok) {
        const unavailable = new ProxyError(502, 'avatar_upstream_unavailable');
        const value = await jsonObject(response, unavailable);
        const detail = value.error;
        const code = detail && typeof detail === 'object' && 'code' in detail ? detail.code : undefined;
        if (
          response.status < 400 ||
          response.status >= 600 ||
          typeof code !== 'string' ||
          !/^[a-z][a-z0-9_]{1,63}$/.test(code)
        )
          throw unavailable;
        if (response.status === 401) passthrough.set('WWW-Authenticate', 'Bearer');
        return Response.json({ error: { code } }, { status: response.status, headers: passthrough });
      }
      if (response.headers.has('Content-Encoding')) {
        void response.body?.cancel().catch(() => {});
        throw new ProxyError(502, 'avatar_upstream_unavailable');
      }
      for (const header of ['Content-Type', 'Content-Length', 'Content-Disposition', 'X-Artifact-Sha256']) {
        const value = response.headers.get(header);
        if (value !== null) passthrough.set(header, value);
      }
      return new Response(response.body, { status: response.status, headers: passthrough });
    } catch (error) {
      if (error instanceof ProxyError) return errorResponse(error.status, error.code);
      return errorResponse(502, 'avatar_upstream_unavailable');
    }
  };
}
