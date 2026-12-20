import { previewValues, registerBuiltins } from '@ekza-studio/editor-core';
import { expect, it, vi } from 'vitest';
import { faceWeights, parseFace } from '../src/mirror/face';
import MirrorPanel from '../src/mirror/MirrorPanel';
import { motionClip, parsePose } from '../src/mirror/motion';
import { render, update } from './render';
import { createTestShell, ShellFrame, waitFor, waveFixtures } from './shell-helpers';

function sample(time: number) {
  const rotations = Array.from({ length: 22 }, () => [0, 0, 0, 1]);
  rotations[7] = [0, 0, Math.sin(time), Math.cos(time)];
  return { time, height: 1, position: [time, 1, 0], rotations };
}

it('rejects malformed frames and keeps quaternions continuous across sign changes', () => {
  expect(parsePose('lost')).toBeNull();
  expect(parsePose(JSON.stringify({ ...sample(0), height: 0 }))).toBeNull();
  expect(parsePose(JSON.stringify({ ...sample(0), rotations: [] }))).toBeNull();
  const end = sample(1);
  end.rotations[7] = [0, 0, 0, 0];
  expect(parsePose(JSON.stringify(end))).toBeNull();
  end.rotations[7] = [0, 0, 0, -1];
  expect(motionClip([sample(0), end]).rotations.leftUpperArm?.values[7]).toEqual(1);
});

it('previews only, releases on tracking loss, and imports an editable clip after explicit record', async () => {
  const { shell, app } = createTestShell(await waveFixtures());
  registerBuiltins(app);
  const target = app.session.getState().activeCharacter;
  if (target === null) throw new Error('Missing fixture target');
  const count = app.store.list('clips').length;
  let receive: (frame: string) => void = () => {};
  let closed = false;
  class Stream {
    onmessage?: (event: { data: string }) => void;
    constructor() {
      receive = (frame) => this.onmessage?.({ data: JSON.stringify({ frame }) });
    }
    close() {
      closed = true;
    }
  }
  vi.stubGlobal('WebSocket', Stream);
  const view = await render(
    <ShellFrame shell={shell}>
      <MirrorPanel />
    </ShellFrame>,
  );
  const send = (t: number) => update(() => receive(JSON.stringify(sample(t))));
  const click = (text: string) =>
    update(() => {
      const button = Array.from(view.container.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
      if (!button || button.disabled) throw new Error(view.container.textContent ?? text);
      button.click();
    });
  try {
    await send(0.2);
    expect(view.container.textContent).toContain('Live · iPhone');
    expect(previewValues(target)?.size).toBeGreaterThan(0);
    await update(() => receive('lost'));
    expect(previewValues(target)).toBeNull();
    expect(app.store.list('clips')).toHaveLength(count);
    await send(1);
    await click('Record');
    await send(1.1);
    await send(1.2);
    await click('Stop');
    await waitFor(
      () =>
        view.container.textContent?.includes('Clip added') === true ||
        view.container.textContent?.includes('Could not add') === true,
      5000,
    );
    expect(view.container.textContent).toContain('Clip added');
    expect(previewValues(target)).toBeNull();
    expect(app.store.list('clips')).toHaveLength(count + 1);
    await click('Resume');
    await send(2);
    await click('Record');
    await send(2.1);
    await update(() => receive('lost'));
    await click('Discard');
    expect(app.store.list('clips')).toHaveLength(count + 1);
  } finally {
    await view.unmount();
    vi.unstubAllGlobals();
    shell.dispose();
    app.dispose();
  }
  expect(closed).toBe(true);
});

it('maps face samples to supported VRM presets and rejects untrusted weights', () => {
  const frame = {
    time: 1,
    face: { blinkLeft: 0.9, blinkRight: 0.1, happy: 1, sad: 0, surprised: 0, aa: 0.5, oh: 0.1, ou: 0.2 },
  };
  expect(parseFace(JSON.stringify(frame))).toEqual(frame);
  expect(faceWeights(frame, ['blinkLeft', 'blinkRight', 'happy'])).toMatchObject({
    blinkLeft: 0.9,
    blinkRight: 0.1,
    happy: 1,
  });
  expect(faceWeights(frame, ['aa', 'blink'])).toMatchObject({ blink: 0.9, blinkLeft: 0, blinkRight: 0, aa: 0.8 });
  for (const face of [{}, { ...frame.face, aa: -1 }, { ...frame.face, happy: 1.2 }, { ...frame.face, blink: 1 }]) {
    expect(parseFace(JSON.stringify({ ...frame, face }))).toBeNull();
  }
});
