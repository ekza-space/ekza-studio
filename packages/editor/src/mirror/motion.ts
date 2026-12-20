import type { ChannelValues, ControlId, HumanBoneName } from '@ekza-studio/doc';
import { writeHumanoidVrma } from '@ekza-studio/io';
import { type HumanoidClipData, importHumanoidClip, type RigProgram } from '@ekza-studio/rig';

// Mirror v1: MotionVRMAExporter.mapping. Absolute hips in metres, local xyzw rotations on identity axes.
const bones = [
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'head',
  'leftShoulder',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'leftToes',
  'rightShoulder',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
  'rightToes',
] as const satisfies readonly HumanBoneName[];

export interface Pose {
  readonly time: number;
  readonly height: number;
  readonly position: number[];
  readonly rotations: number[][];
}

function vector(v: unknown, size: number): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === size &&
    v.every((x: unknown) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 1000)
  );
}

export function parsePose(text: string): Pose | null {
  if (text.length > 4096) return null;
  try {
    const pose = JSON.parse(text) as Pose;
    if (
      Number.isFinite(pose.time) &&
      pose.time >= 0 &&
      Number.isFinite(pose.height) &&
      pose.height > 0.01 &&
      pose.height < 4 &&
      vector(pose.position, 3) &&
      Array.isArray(pose.rotations) &&
      pose.rotations.length === bones.length &&
      pose.rotations.every((v) => vector(v, 4) && Math.abs(Math.hypot(...v) - 1) < 0.001)
    )
      return pose;
  } catch {
    return null;
  }
  return null;
}

export function motionClip(frames: readonly Pose[]): HumanoidClipData {
  const first = frames[0];
  if (!first) throw new Error('No live samples');
  const times = Float32Array.from(frames, (frame) => frame.time - first.time);
  const rotations: Partial<Record<HumanBoneName, { times: Float32Array; values: Float32Array }>> = {};
  for (const [index, bone] of bones.entries()) {
    const values = new Float32Array(frames.length * 4);
    for (const [i, frame] of frames.entries()) {
      const q = frame.rotations[index] as number[];
      const offset = i * 4;
      // Keep adjacent keys on the same quaternion hemisphere, including near a half turn.
      const flip = i > 0 && q.reduce((sum, x, c) => sum + x * (values[offset - 4 + c] as number), 0) < 0;
      values.set(flip ? q.map((x) => -x) : q, offset);
    }
    rotations[bone] = { times, values };
  }
  return {
    name: 'Mirror Live',
    duration: times.at(-1) ?? 0,
    presentBones: bones,
    restHipsPosition: [0, first.height, 0],
    hips: { times, values: Float32Array.from(frames.flatMap((frame) => frame.position)) },
    rotations,
    interpolation: {},
  };
}

export function previewPose(program: RigProgram, frame: Pose): Map<ControlId, ChannelValues> {
  const result = importHumanoidClip(motionClip([frame]), program, {
    fps: { num: 30, den: 1 },
    keyMode: 'source-times',
    eulerFilter: false,
    reduce: null,
    hipsScale: 'auto',
    ik: 'auto',
  });
  const values = new Map<ControlId, ChannelValues>();
  for (const curve of result.curves) {
    const key = curve.keys[0];
    if (!key) continue;
    const channels: ChannelValues = values.get(curve.control) ?? {};
    channels[curve.channel] = key.v;
    values.set(curve.control, channels);
  }
  return values;
}

export function encodeTake(frames: readonly Pose[]): Promise<Uint8Array> {
  return writeHumanoidVrma(motionClip(frames), {
    generator: 'Ekza Mirror Live Link',
    credit: '',
    license: 'NOASSERTION',
    source: 'Local motion capture',
  });
}
