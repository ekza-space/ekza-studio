import { Buffer } from 'node:buffer';
import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createAvatarCheckoutProxy } from '../app/api/avatar/checkout-proxy';

const KEY = Buffer.alloc(32, 0x5e);
const ALICE = '62acebee-f2e1-43d0-b7dc-95c2b4003735';
const SESSION = 'Bearer existing-studio-session-token';
const ENV = {
  AVATAR_CHECKOUT_ENABLED: '1',
  AVATAR_STUDIO_ASSERTION_KEY_ID: 'test',
  AVATAR_STUDIO_ASSERTION_KEY: KEY.toString('base64url'),
  AVATAR_STUDIO_REGISTRY_ORIGIN: 'https://registry.example.invalid',
  AVATAR_PIPELINE_ORIGIN: 'http://127.0.0.1:8790',
};

function request(path: string, options: RequestInit = {}) {
  const headers = new Headers(options.headers);
  if (!headers.has('Authorization')) headers.set('Authorization', SESSION);
  return new Request(`https://studio.example.invalid/api/avatar/${path}`, { ...options, headers });
}

function registryResponse(id = ALICE) {
  return Response.json({ user: { id, email: 'private@example.invalid' } });
}

function recordFetches(...responses: Response[]) {
  const calls: Request[] = [];
  const fetcher: typeof fetch = async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(new Request(input, init));
    const response = responses.shift();
    if (!response) throw new Error('Unexpected upstream request');
    return response;
  };
  return { fetcher, calls };
}

function assertionParts(request: Request) {
  const authorization = request.headers.get('Authorization') ?? '';
  const [head, claims, signature] = authorization.slice('Bearer '.length).split('.');
  if (!head || !claims || !signature) throw new Error('Expected a signed request assertion');
  return { head, claims, signature };
}

describe('paid avatar checkout proxy', () => {
  it('verifies the existing session and signs the exact backend checkout request', async () => {
    const { fetcher, calls } = recordFetches(
      registryResponse(),
      Response.json(
        { checkout_id: 'inv-fixture' },
        {
          status: 201,
          headers: { 'Set-Cookie': 'internal=test', Location: '/private' },
        },
      ),
    );
    const data = '{"sku": "rigged-avatar-v1", "lines": []}';
    const response = await createAvatarCheckoutProxy(
      ENV,
      fetcher,
    )(
      request('checkouts', {
        method: 'POST',
        body: data,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'checkout-01', 'X-Account-Id': 'forged' },
      }),
    );
    expect(response.status).toBe(201);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.headers.get('Location')).toBeNull();
    expect(await response.json()).toEqual({ checkout_id: 'inv-fixture' });

    expect(calls).toHaveLength(2);
    const [registry, pipeline] = calls;
    if (!registry || !pipeline) throw new Error('Expected Registry and Pipeline requests');
    expect(registry.url).toBe('https://registry.example.invalid/v1/studio/session');
    expect(registry.headers.get('Authorization')).toBe(SESSION);
    expect(registry.redirect).toBe('error');
    expect(pipeline.url).toBe('http://127.0.0.1:8790/v1/checkouts');
    expect(pipeline.redirect).toBe('error');
    expect(await pipeline.text()).toBe(data);
    const headers = pipeline.headers;
    expect(headers.get('X-Account-Id')).toBeNull();
    expect(headers.get('Idempotency-Key')).toBe('checkout-01');
    const { head, claims, signature } = assertionParts(pipeline);
    expect(JSON.parse(Buffer.from(head, 'base64url').toString())).toEqual({
      alg: 'HS256',
      typ: 'ekza-avatar-request+jwt',
      kid: 'test',
    });
    const payload = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { iat: number; exp: number };
    expect(payload).toMatchObject({
      iss: 'ekza-studio',
      aud: 'ekza-avatar-pipeline',
      sub: ALICE,
      method: 'POST',
      target: '/v1/checkouts',
      body_sha256: createHash('sha256').update(data).digest('hex'),
      idempotency_key: 'checkout-01',
    });
    expect(payload.exp - payload.iat).toBe(45);
    expect(signature).toBe(createHmac('sha256', KEY).update(`${head}.${claims}`).digest('base64url'));
  });

  it('signs a sketch upload over its exact original bytes', async () => {
    const { fetcher, calls } = recordFetches(
      registryResponse(),
      Response.json({ input_id: 'upl-fixture' }, { status: 201 }),
    );
    const sketch = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
    const response = await createAvatarCheckoutProxy(
      ENV,
      fetcher,
    )(
      request('uploads', {
        method: 'POST',
        headers: { 'Content-Type': 'image/png' },
        body: sketch,
      }),
    );
    expect(response.status).toBe(201);
    const pipeline = calls[1];
    if (!pipeline) throw new Error('Expected a Pipeline upload request');
    expect(pipeline.url).toBe('http://127.0.0.1:8790/v1/uploads');
    expect(pipeline.headers.get('Content-Type')).toBe('image/png');
    expect(new Uint8Array(await pipeline.arrayBuffer())).toEqual(sketch);
    const { claims } = assertionParts(pipeline);
    expect(JSON.parse(Buffer.from(claims, 'base64url').toString())).toMatchObject({
      body_sha256: createHash('sha256').update(sketch).digest('hex'),
    });
  });

  it('rejects out-of-contract routes and accounts and enforces the actual byte count', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(registryResponse('operator'))
      .mockResolvedValueOnce(registryResponse());
    const handle = createAvatarCheckoutProxy(ENV, fetcher);
    expect((await handle(request('catalog?ignored=1'))).status).toBe(404);
    expect((await handle(request('jobs/job-invalid/artifacts/vrm'))).status).toBe(404);
    expect((await handle(request('catalog', { headers: { Authorization: 'Bearer short' } }))).status).toBe(401);
    expect(fetcher).not.toHaveBeenCalled();

    expect((await handle(request('catalog'))).status).toBe(502);
    const oversized = new Uint8Array(8 * (32 * 1024 + 4096) + 1);
    expect(
      (
        await handle(
          request('checkouts', {
            method: 'POST',
            body: oversized,
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'checkout-01' },
          }),
        )
      ).status,
    ).toBe(413);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('uses private streaming downloads and keeps internal error fields out of the response', async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(registryResponse())
      .mockResolvedValueOnce(
        new Response('glTF', {
          headers: {
            'Content-Type': 'model/gltf-binary',
            'Content-Length': '4',
            'Content-Disposition': "attachment; filename*=UTF-8''avatar.vrm",
            'X-Artifact-Sha256': 'f'.repeat(64),
          },
        }),
      )
      .mockResolvedValueOnce(registryResponse())
      .mockResolvedValueOnce(
        Response.json(
          { error: { code: 'rail_unavailable', diagnostic: 'internal' } },
          {
            status: 503,
            headers: { 'X-Request-ID': 'fixture', 'Retry-After': '60' },
          },
        ),
      );
    const handle = createAvatarCheckoutProxy(ENV, fetcher);
    const download = await handle(request(`jobs/job-${'b'.repeat(32)}/artifacts/vrm`));
    expect(download.headers.get('Content-Type')).toBe('model/gltf-binary');
    expect(download.headers.get('X-Artifact-Sha256')).toBe('f'.repeat(64));
    expect(await download.text()).toBe('glTF');
    const error = await handle(request('catalog'));
    expect(error.status).toBe(503);
    expect(error.headers.get('X-Request-ID')).toBe('fixture');
    expect(await error.json()).toEqual({ error: { code: 'rail_unavailable' } });
  });
});
