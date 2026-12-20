import { readFixture } from '@ekza-studio/doc/testing';
import { createVRMAnimationClip, type VRMAnimation, VRMAnimationLoaderPlugin } from '@pixiv/three-vrm-animation';
import { AnimationMixer } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { expect, it } from 'vitest';
import { loadGltfInNode } from '../src/testing';
import { validateGltf } from '../src/validate/validate';
import { writeFaceVrma } from '../src/vrma/face';

const face = { blinkLeft: 0, blinkRight: 0, happy: 0, sad: 0, surprised: 0, aa: 0, oh: 0, ou: 0 };

it('plays a facial take with no skeleton tracks on Seed-san via three-vrm-animation', async () => {
  const bytes = await writeFaceVrma([
    { time: 3, face },
    { time: 4, face: { ...face, blinkLeft: 1, happy: 0.8, aa: 0.6 } },
  ]);
  const report = await validateGltf(bytes);
  expect(report.issues.filter((i) => i.severity === 0)).toEqual([]);
  const loader = new GLTFLoader();
  loader.register((parser) => new VRMAnimationLoaderPlugin(parser));
  const gltf = await loader.parseAsync(bytes.slice().buffer, '');
  const animation = (gltf.userData['vrmAnimations'] as VRMAnimation[])[0];
  const { vrm } = await loadGltfInNode(readFixture('seed-san.vrm'));
  if (!vrm || !animation) throw new Error('Missing model or animation');
  const clip = createVRMAnimationClip(animation, vrm);
  expect(clip.duration).toBeCloseTo(1);
  const mixer = new AnimationMixer(vrm.scene);
  mixer.clipAction(clip).play();
  mixer.setTime(0.5);
  expect(vrm.expressionManager?.getValue('blinkLeft')).toBeCloseTo(0.5);
  expect(vrm.expressionManager?.getValue('blinkRight')).toBeCloseTo(0);
  expect(vrm.expressionManager?.getValue('happy')).toBeCloseTo(0.4);
  expect(vrm.expressionManager?.getValue('aa')).toBeCloseTo(0.3);
});

it('rejects duplicate timestamps and invalid expression weights', () => {
  expect(() =>
    writeFaceVrma([
      { time: 1, face },
      { time: 1, face },
    ]),
  ).toThrow('Invalid face sample timing');
  expect(() =>
    writeFaceVrma([
      { time: 1, face },
      { time: 2, face: { ...face, happy: Infinity } },
    ]),
  ).toThrow('Invalid face weight');
});
