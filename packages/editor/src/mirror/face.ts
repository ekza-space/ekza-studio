import type { CharacterId } from '@ekza-studio/doc';
import { FACE_PRESETS, type FaceSample } from '@ekza-studio/io';
import type { ViewportManager } from '@ekza-studio/viewport';

export function parseFace(text: string): FaceSample | null {
  if (text.length > 4096 || !text.includes('"face"')) return null;
  try {
    const sample = JSON.parse(text) as FaceSample;
    if (
      !Number.isFinite(sample.time) ||
      sample.time < 0 ||
      !sample.face ||
      Object.keys(sample.face).length !== FACE_PRESETS.length
    )
      return null;
    if (
      !FACE_PRESETS.every((name) => {
        const value = sample.face[name];
        return Number.isFinite(value) && value >= 0 && value <= 1;
      })
    )
      return null;
    return sample;
  } catch {
    return null;
  }
}

export interface FaceTake {
  readonly character: CharacterId;
  readonly frames: FaceSample[];
}

export function faceWeights({ face }: FaceSample, names: readonly string[]): Record<string, number> {
  const weights: Record<string, number> = { ...face };
  // Older VRMs often provide a single two-eye expression.
  if (names.includes('blink') && !(names.includes('blinkLeft') && names.includes('blinkRight'))) {
    weights['blink'] = Math.max(face.blinkLeft, face.blinkRight);
    weights['blinkLeft'] = 0;
    weights['blinkRight'] = 0;
  }
  if (names.includes('aa')) {
    if (!names.includes('oh')) weights['aa'] = face.aa + face.oh;
    if (!names.includes('ou')) weights['aa'] = Math.min(1, (weights['aa'] ?? 0) + face.ou);
  }
  return weights;
}

/** Expression overlays are independent of the skeletal preview and never replace the running body clip. */
export class FacePreview {
  private binding: ReturnType<ViewportManager['beginFacePreview']> = null;
  private animation: number | null = null;
  latest: { character: CharacterId; sample: FaceSample } | null = null;
  capture: FaceTake | null = null;

  startCapture(): void {
    if (this.latest) this.capture = { character: this.latest.character, frames: [this.latest.sample] };
  }

  finishCapture(): FaceTake | null {
    const take = this.capture;
    this.capture = null;
    return take;
  }

  show(view: ViewportManager | null, character: CharacterId, sample: FaceSample): number {
    if (!view) return 0;
    this.binding ??= view.beginFacePreview(character, [...FACE_PRESETS, 'blink']);
    const binding = this.binding;
    if (!binding || !binding.apply(faceWeights(sample, binding.names))) return 0;
    this.latest = { character, sample };
    return binding.names.length;
  }

  clear(): void {
    if (this.animation !== null) cancelAnimationFrame(this.animation);
    this.animation = null;
    this.latest = null;
    this.binding?.dispose();
    this.binding = null;
  }

  replay(take: FaceTake, view: () => ViewportManager | null, done: () => void): void {
    this.clear();
    const start = performance.now();
    let index = 0;
    const tick = (): void => {
      const elapsed = (performance.now() - start) / 1000;
      const time = elapsed + (take.frames[0]?.time ?? 0);
      while ((take.frames[index + 1]?.time ?? Infinity) <= time) index++;
      const sample = take.frames[index];
      if (
        !sample ||
        (index === take.frames.length - 1 && time > sample.time + 0.06) ||
        !this.show(view(), take.character, sample)
      ) {
        this.clear();
        done();
        return;
      }
      this.animation = requestAnimationFrame(tick);
    };
    tick();
  }
}
