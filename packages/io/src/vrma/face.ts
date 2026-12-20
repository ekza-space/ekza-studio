import { InputAccessors, newDocument, writeDocument } from '../writers/document';
import { VRMC_VRM_ANIMATION, VRMCVrmAnimation } from './extension';

export const FACE_PRESETS = ['blinkLeft', 'blinkRight', 'aa', 'oh', 'ou', 'happy', 'sad', 'surprised'] as const;
export interface FaceSample {
  readonly time: number;
  readonly face: Readonly<Record<(typeof FACE_PRESETS)[number], number>>;
}

/** VRMA 1.0 expression weights are the X component of translation on dedicated nodes. */
export function writeFaceVrma(samples: readonly FaceSample[]): Promise<Uint8Array> {
  const first = samples[0];
  if (!first || samples.length < 2) throw new Error('A face take needs at least two samples');
  const times = Float32Array.from(samples, (s) => s.time - first.time);
  if (times.some((time, i) => !Number.isFinite(time) || (i > 0 && time <= (times[i - 1] ?? 0))))
    throw new Error('Invalid face sample timing');
  const doc = newDocument('Ekza Mirror Live Link', {});
  const buffer = doc.createBuffer();
  const scene = doc.createScene();
  const extension = doc.createExtension(VRMCVrmAnimation).createHumanoid();
  doc.getRoot().setDefaultScene(scene).setExtension(VRMC_VRM_ANIMATION, extension);
  const animation = doc.createAnimation('Mirror Face');
  const input = new InputAccessors(doc, buffer).get(times);
  for (const name of FACE_PRESETS) {
    const node = doc.createNode(name);
    scene.addChild(node);
    extension.setPreset(name, node);
    const values = new Float32Array(samples.length * 3);
    samples.forEach((s, i) => {
      const weight = s.face[name];
      if (!Number.isFinite(weight) || weight < 0 || weight > 1) throw new Error('Invalid face weight');
      values[i * 3] = weight;
    });
    const output = doc.createAccessor().setType('VEC3').setArray(values).setBuffer(buffer);
    const sampler = doc.createAnimationSampler().setInput(input).setOutput(output).setInterpolation('LINEAR');
    animation.addSampler(sampler);
    animation.addChannel(
      doc.createAnimationChannel().setTargetNode(node).setTargetPath('translation').setSampler(sampler),
    );
  }
  return writeDocument(doc);
}
