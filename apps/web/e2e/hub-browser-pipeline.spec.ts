import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { readGlb, sampleBytes } from './helpers/g4-export';
test.use({ hasTouch: true, viewport: { width: 1194, height: 834 } });

const hubUrl = process.env['EKZA_HUB_E2E_URL'];

// Frontend integration with explicit API fixtures. The companion Registry test exercises real local Supabase.
test('Hub navigation, Studio return, sign-in, private draft and explicit OMOBA submission', async ({
  page,
  context,
  browserName,
}, info) => {
  test.skip(hubUrl === undefined, 'Opt in with EKZA_HUB_E2E_URL=http://localhost:7203 and run Hub separately');
  test.setTimeout(180_000);
  const key = '100avatars-r1:e77c6b30-8cd4-45cc-ba6f-ae4bfb52511e';
  const cid = 'QmWBtXeAwimYQLeZPvnMVH8M45MLMee8GyQpVkoKUDi93y';
  let signedIn = false;
  let stored: Buffer | undefined;
  let asset!: {
    currentRevisionId: string | null;
    revision: { status: string; sourceSha256: string | null; sourceSizeBytes: number | null } & Record<string, unknown>;
  } & Record<string, unknown>;
  let rendition: { submissions: Record<string, string>[] } & Record<string, unknown>;
  const writes: string[] = [];
  const uuid = '11111111-1111-4111-8111-111111111111';
  const revision = '22222222-2222-4222-8222-222222222222';
  // This scenario checks navigation and handoff, not live gateway availability or thumbnail rendering.
  await context.route('https://ekza.mypinata.cloud/ipfs/**', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>',
    }),
  );
  await context.route(`https://ekza.mypinata.cloud/ipfs/${cid}`, (route) =>
    route.fulfill({ body: Buffer.from(sampleBytes('polybot.vrm')), headers: { 'access-control-allow-origin': '*' } }),
  );
  await context.route('**/api/studio/**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace('/api/studio/', '');
    const method = request.method();
    if (method !== 'GET') writes.push(`${method} ${path}`);
    const reply = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === 'status') return reply({ enabled: true });
    if (path === 'session')
      return signedIn
        ? reply({ user: { id: uuid, username: 'Pipeline creator', email: 'pipeline@example.test', role: 'creator' } })
        : reply({ error: { message: 'Sign in' } }, 401);
    if (path === 'sessions') {
      signedIn = true;
      return reply({});
    }
    if (path === 'projects')
      return reply({
        items: [
          {
            projectId: 'omoba',
            name: 'OMOBA',
            owner: false,
            accepts: [{ assetKind: 'avatar', platform: 'desktop', profile: 'humanoid-glb-v1' }],
          },
        ],
      });
    if (path === 'profiles') return reply({ items: [] });
    if (path === 'assets/catalog' || path === 'assets/library') return reply({ items: [] });
    if (path === 'assets' && method === 'GET') return reply({ items: asset ? [asset] : [] });
    if (path === 'assets' && method === 'POST') {
      asset = {
        ...(request.postDataJSON() as Record<string, unknown>),
        avatarId: uuid,
        creator: { id: uuid, username: 'Pipeline creator' },
        currentRevisionId: null,
        revision: {
          revisionId: revision,
          status: 'draft',
          sourceSha256: null,
          sourceSizeBytes: null,
          sourceUrl: null,
          thumbnailUrl: null,
          iosUrl: null,
          iosSha256: null,
          iosSizeBytes: null,
          error: null,
          reviewNote: null,
          updatedAt: new Date().toISOString(),
        },
      };
      return reply(asset, 201);
    }
    if (path === `revisions/${revision}/source`) {
      const bytes = request.postDataBuffer() ?? stored;
      if (!bytes) throw new Error('Missing VRM upload');
      writeFileSync(info.outputPath('animated.vrm'), bytes);
      const { json } = readGlb(bytes);
      expect(json.extensions?.['VRM']).toBeDefined();
      expect(json.animations?.map((c) => c.name).sort()).toEqual(['attack', 'cast', 'death', 'idle', 'walk']);
      for (const animation of json.animations ?? [])
        expect(animation).toMatchObject({
          channels: expect.arrayContaining([expect.objectContaining({ target: expect.any(Object) })]),
        });
      asset.revision.sourceSha256 = createHash('sha256').update(bytes).digest('hex');
      asset.revision.sourceSizeBytes = bytes.length;
      return reply(asset);
    }
    if (path === `revisions/${revision}/submit`) {
      asset.revision.status = 'review';
      return reply(asset);
    }
    if (path === `revisions/${revision}/renditions`) {
      if (method === 'POST') {
        rendition = {
          renditionId: uuid,
          revisionId: revision,
          platform: 'desktop',
          profile: 'humanoid-glb-v1',
          status: 'ready',
          format: 'glb',
          origin: 'built',
          sha256: 'a'.repeat(64),
          sizeBytes: 123,
          error: null,
          submissions: [],
        };
        return reply(rendition, 202);
      }
      return reply({ items: rendition ? [rendition] : [] });
    }
    if (path === `renditions/${uuid}/submissions`) {
      expect(request.postDataJSON()).toEqual({ projectId: 'omoba' });
      rendition.submissions = [{ submissionId: revision, renditionId: uuid, projectId: 'omoba', status: 'pending' }];
      return reply(rendition.submissions[0]);
    }
    return reply({ items: [] });
  });
  await page.goto(`${hubUrl}/studio?view=catalog`, { waitUntil: 'domcontentloaded' });
  await page.getByRole('link', { name: 'Open Avatar Library', exact: true }).click();
  await expect(page).toHaveURL(/\/(library\/|studio-assets)/);
  await page.goto(`${hubUrl}/library/#${encodeURIComponent(key)}`, { waitUntil: 'domcontentloaded' });
  await page.locator('#open-studio').click();
  await expect(page.getByRole('heading', { name: 'Animate Polybot' })).toBeVisible();
  const popupPromise = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Open in Studio →' }).click();
  const editor = await popupPromise;
  await expect(editor).toHaveURL(/\/app\?/, { timeout: 30000 });
  const pack = editor.getByTestId('halo-library-omoba');
  await expect(pack).toBeEnabled({ timeout: 45000 });
  // Customize Walk before filling the missing game slots. A repeated Walk would break the output contract.
  await editor.getByTestId('halo-library-expand-walk').tap();
  await editor.getByTestId('halo-library-inplace-walk').tap();
  await expect(editor.getByTestId('halo-library-inplace-walk')).toHaveAttribute('aria-pressed', 'true');
  await editor.getByTestId('halo-library-add-walk').tap();
  await expect(editor.getByTestId('halo-clip-chip-Walk')).toBeAttached({ timeout: 15000 });
  await pack.tap();
  await expect(pack).toHaveText(/slots filled/, { timeout: 30000 });
  await editor.getByTestId('halo-sheet-library').getByRole('button', { name: 'Close', exact: true }).tap();
  await editor.getByTestId('halo-share').tap();
  const send = editor.getByRole('button', { name: 'Send animated VRM to Hub' });
  await expect(send).toBeEnabled({ timeout: 30000 });
  if (browserName === 'chromium') {
    const saved = editor.waitForEvent('download');
    await editor.getByTestId('halo-share-save').tap();
    await (await saved).saveAs(info.outputPath('animated.ekzanim'));
    await expect(editor.getByRole('button', { name: 'Save project to Hub' })).toBeEnabled();
  }
  await expect(page).toHaveURL(/studio-edit/);
  await send.tap();
  await expect(editor.getByRole('button', { name: 'Saved in Hub' })).toBeVisible();
  await expect(page).toHaveURL(/view=new.*draft=/);
  await expect(page.getByText('Sign in to continue', { exact: true })).toBeVisible();
  await page.reload(); // the exported bytes survive the auth boundary and a real page reload
  // WebKit does not expose the File PUT body to Playwright. Read Hub's persisted
  // bytes after reload. Hub compares their SHA-256 with the file it actually uploads.
  if (browserName === 'webkit') {
    const encoded = await page.evaluate(async () => {
      const id = new URL(location.href).searchParams.get('draft')!;
      return new Promise<string>((resolve, reject) => {
        const open = indexedDB.open('ekza-studio-handoffs');
        open.onerror = () => reject(open.error ?? new Error('Cannot read saved Hub draft'));
        open.onsuccess = () => {
          const read = open.result.transaction('drafts').objectStore('drafts').get(id);
          open.result.close();
          read.onerror = () => reject(read.error ?? new Error('Cannot read saved Hub draft'));
          read.onsuccess = () => {
            const reader = new FileReader();
            reader.onerror = () => reject(reader.error ?? new Error('Cannot read saved Hub draft'));
            reader.onload = () => resolve((reader.result as string).split(',')[1]!);
            reader.readAsDataURL(new Blob([(read.result as { bytes: ArrayBuffer }).bytes]));
          };
        };
      });
    });
    stored = Buffer.from(encoded, 'base64');
  }
  await page.getByLabel('Email', { exact: true }).fill('pipeline@example.test');
  await page.getByLabel('Password', { exact: true }).fill('not-a-real-password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByLabel('Avatar name', { exact: true })).toHaveValue('Polybot — animated');
  await expect(page.getByLabel('Attribution', { exact: false })).toHaveValue(/Polygonal-Mind/);
  await page.getByRole('button', { name: 'Save private draft' }).click();
  await expect(page).toHaveURL(/view=uploads/);
  expect(asset.revision.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(writes).toEqual(['POST sessions', 'POST assets', `PUT revisions/${revision}/source`]);
  await page.getByRole('button', { name: 'Submit this version' }).click();
  await expect(page.getByText('In review', { exact: true })).toBeVisible();
  // A curator approval is separate; this fixture represents its eventual API result, never auto-approves it.
  asset.revision.status = 'published';
  asset.currentRevisionId = revision;
  await page.reload();
  await page.getByRole('button', { name: 'Prepare for OMOBA' }).click();
  await page.getByRole('button', { name: 'Submit to OMOBA', exact: true }).click();
  await expect(page.getByText('Waiting for the game', { exact: true })).toBeVisible();
  expect(writes.at(-1)).toBe(`POST renditions/${uuid}/submissions`);
  await page.screenshot({ path: info.outputPath('submission.png'), fullPage: true });
  await editor.close();
});
