import type { CharacterId } from '@ekza-studio/doc';
import { registerChannelSourceProvider } from '@ekza-studio/editor-core';
import { isHumanoidProgram } from '@ekza-studio/rig';
import { writeFaceVrma } from '@ekza-studio/io';
import { FacePreview, parseFace, type FaceTake } from './face';
import { Button } from '@ekza-studio/ui';
import { type JSX, useEffect, useRef, useState } from 'react';
import { useShell } from '../shell/context';
import { encodeTake, type Pose, parsePose, previewPose } from './motion';

interface Invite {
  readonly url: string;
  readonly qr: string | null;
}
interface Take {
  readonly character: CharacterId;
  readonly frames: Pose[];
}
const command = 'node packages/mcp-server/mirror-link.mjs';

export default function MirrorPanel(): JSX.Element {
  const shell = useShell();
  const { app } = shell;
  const [attempt, retry] = useState(0);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [offline, setOffline] = useState(false);
  const [status, setStatus] = useState('Connecting…');
  const [live, setLive] = useState(false);
  const [recording, setRecording] = useState(false);
  const [take, setTake] = useState<Take | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState('');
  const [seconds, setSeconds] = useState(0);
  const [face] = useState(() => new FacePreview());
  const [faceLive, setFaceLive] = useState(false);
  const [faceTake, setFaceTake] = useState<FaceTake | null>(null);
  const [replaying, setReplaying] = useState(false);
  const capture = useRef<Take | null>(null);
  const latest = useRef<{ character: CharacterId; pose: Pose } | null>(null);
  const paused = useRef(false);
  const version = useRef(0);

  useEffect(() => {
    let channels: ReturnType<typeof previewPose> | null = null;
    let last = 0;
    let demo = false;
    let disposed = false;
    const unregister = registerChannelSourceProvider('preview', {
      get version() {
        return version.current;
      },
      values: (character) => (character === latest.current?.character ? channels : null),
    });
    const reset = (message: string): void => {
      if (!paused.current) face.clear();
      if (face.capture) {
        setFaceTake(face.finishCapture());
        setRecording(false);
        paused.current = true;
      }
      setFaceLive(false);
      const recording = capture.current;
      if (recording) {
        capture.current = null;
        setRecording(false);
        setTake(recording);
        paused.current = true;
      }
      latest.current = null;
      channels = null;
      version.current++;
      app.requestFrame();
      setLive(false);
      setStatus(message);
    };
    const offline = (): void => {
      setInvite(null);
      setNotice('');
      setOffline(true);
      reset('Check the bridge and allow local network access. Close other Live Link tabs.');
    };
    const stream = (text: string): void => {
      if (paused.current) return;
      const sample = parseFace(text);
      if (sample) {
        const character = app.session.getState().activeCharacter;
        const now = performance.now();
        if (!character) {
          reset('Select a VRM with expressions.');
          return;
        }
        const prev = face.latest;
        if (
          latest.current ||
          (prev &&
            (character !== prev.character ||
              sample.time <= prev.sample.time ||
              sample.time - prev.sample.time > 0.5 ||
              now - last > 650))
        ) {
          reset('Tracking changed.');
          if (paused.current) return;
        }
        last = now;
        const first = !face.latest;
        const count = face.show(shell.ui.getState().viewport, character, sample);
        if (!count) {
          reset('No supported expressions. Try Seed-san.');
          return;
        }
        if (first) {
          setStatus((demo ? 'Face demo' : 'Live face') + ' · ' + count + ' VRM presets');
          setFaceLive(true);
        }
        const active = face.capture;
        if (active) {
          active.frames.push(sample);
          const duration = sample.time - (active.frames[0]?.time ?? 0);
          setSeconds(Math.floor(duration));
          if (duration >= 60 || active.frames.length >= 1800) reset('Take limit reached.');
        }
        return;
      }
      if (face.latest) {
        reset('Waiting for face tracking…');
        if (paused.current || text === 'lost') return;
      }
      const pose = parsePose(text);
      if (!pose) {
        reset('Waiting for body tracking…');
        return;
      }
      const character = app.session.getState().activeCharacter;
      const runtime = character === null ? undefined : app.characters.get(character);
      if (!character || !runtime || !isHumanoidProgram(runtime.program)) {
        reset('Select a rigged VRM character.');
        return;
      }
      const previous = latest.current;
      const now = performance.now();
      const previousIsContinuous =
        !previous ||
        !(
          character !== previous.character ||
          pose.time <= previous.pose.time ||
          pose.time - previous.pose.time > 0.5 ||
          now - last > 650
        );
      if (!previousIsContinuous) {
        reset('Tracking changed.');
        if (paused.current) return;
      }
      last = now;
      try {
        channels = previewPose(runtime.program, pose);
      } catch {
        reset('Could not retarget this pose.');
        return;
      }
      latest.current = { character, pose };
      version.current++;
      app.requestFrame();
      if (!previous || !previousIsContinuous) {
        setStatus(demo ? 'Local demo · synthetic motion' : 'Live · iPhone');
        setLive(true);
      }
      const active = capture.current;
      const first = active?.frames[0];
      if (active && first) {
        active.frames.push(pose);
        const duration = pose.time - first.time;
        setSeconds(Math.floor(duration));
        if (duration >= 60 || active.frames.length >= 1800) reset('Take limit reached.');
      }
    };
    const watchdog = setInterval(() => {
      if (
        !paused.current &&
        face.latest &&
        (performance.now() - last > 650 || face.latest.character !== app.session.getState().activeCharacter)
      )
        reset('Waiting for face tracking…');
      if (
        latest.current &&
        (performance.now() - last > 650 || latest.current.character !== app.session.getState().activeCharacter)
      )
        reset('Waiting for body tracking…');
    }, 200);
    let socket: WebSocket | undefined;
    try {
      socket = new WebSocket('ws://127.0.0.1:47831/v1');
      socket.onclose = () => {
        if (!disposed) offline();
      };
      socket.onmessage = (event) => {
        if (disposed || typeof event.data !== 'string' || event.data.length > 65536) return;
        try {
          const message = JSON.parse(event.data) as Record<string, unknown>;
          if (typeof message.frame === 'string') stream(message.frame);
          else if (message.paired === true) {
            if (!paused.current) setNotice('');
            demo = message.demo === true;
            setInvite(null);
            reset('Waiting for body tracking…');
          } else if (typeof message.url === 'string' && message.url.startsWith('ekzamirror://live/v1?')) {
            if (!paused.current) setNotice('');
            reset('Pair your iPhone');
            setInvite({ url: message.url, qr: typeof message.qr === 'string' ? message.qr : null });
          }
        } catch {
          reset('Invalid Live Link message.');
        }
      };
    } catch {
      offline();
    }
    return () => {
      disposed = true;
      socket?.close();
      clearInterval(watchdog);
      face.clear();
      unregister();
      latest.current = null;
      app.requestFrame();
    };
  }, [app, attempt, face, shell]);

  function resume(): void {
    face.clear();
    setFaceTake(null);
    setReplaying(false);
    paused.current = false;
    setTake(null);
    setSaved(false);
    setNotice('');
    if (!offline) setStatus('Waiting for body tracking…');
  }
  async function save(value: Take): Promise<void> {
    setSaving(true);
    setNotice('');
    try {
      const bytes = await encodeTake(value.frames);
      const result = await shell.runFromUi('file.importAnimation', {
        name: 'Mirror Live.vrma',
        character: value.character,
        bytes,
        options: { keyMode: 'resample', clipFps: { num: 30, den: 1 } },
      });
      if (result.status !== 'finished') throw new Error('Import failed');
      setSaved(true);
      setTake(null);
    } catch {
      setNotice('Could not add the clip. Restore the original character and retry.');
    } finally {
      setSaving(false);
    }
  }
  async function saveFace(value: FaceTake): Promise<void> {
    setSaving(true);
    try {
      const bytes = await writeFaceVrma(value.frames);
      app.services.files.download('Mirror Face.vrma', bytes, 'model/gltf-binary');
      setNotice('Face take exported. Studio’s timeline supports body keys only.');
    } catch {
      setNotice('Could not export the face take.');
    } finally {
      setSaving(false);
    }
  }

  function stop(): void {
    if (face.capture) {
      setFaceTake(face.finishCapture());
      face.clear();
      paused.current = true;
      setFaceLive(false);
      setRecording(false);
      return;
    }
    const value = capture.current;
    if (!value) return;
    capture.current = null;
    paused.current = true;
    latest.current = null;
    version.current++;
    app.requestFrame();
    setRecording(false);
    setLive(false);
    setTake(value);
    if (value.frames.length > 1) void save(value);
  }

  return (
    <aside
      aria-label="Mirror Live Link"
      data-testid="mirror-panel"
      className="fixed top-14 right-3 z-50 flex max-h-[80vh] w-72 flex-col gap-3 overflow-auto rounded-button border border-line bg-panel p-3 text-ui text-fg shadow-popover"
    >
      <div className="flex items-center justify-between">
        <strong>Mirror Live Link</strong>
        <Button
          size="sm"
          disabled={saving || recording || take !== null || faceTake !== null}
          onClick={() => shell.ui.setState({ mirrorOpen: false })}
        >
          Close
        </Button>
      </div>
      <output>
        {faceTake
          ? 'Face take · ' + faceTake.frames.length + ' samples'
          : saving
            ? 'Adding clip…'
            : saved
              ? 'Clip added · Preview paused'
              : take
                ? 'Preview paused'
                : status}
      </output>
      {faceTake ? (
        <>
          <span>Expression take only. Replay it here or export for a compatible VRMA player.</span>
          <div className="flex gap-2">
            <Button
              disabled={replaying || faceTake.frames.length < 2}
              onClick={() => {
                setReplaying(true);
                face.replay(
                  faceTake,
                  () =>
                    app.session.getState().activeCharacter === faceTake.character ? shell.ui.getState().viewport : null,
                  () => setReplaying(false),
                );
              }}
            >
              {replaying ? 'Playing…' : 'Replay'}
            </Button>
            <Button disabled={saving || faceTake.frames.length < 2} onClick={() => void saveFace(faceTake)}>
              Save .vrma
            </Button>
          </div>
          <Button disabled={saving} onClick={resume}>
            Discard &amp; resume
          </Button>
        </>
      ) : take ? (
        <div className="flex gap-2">
          <Button disabled={saving || take.frames.length < 2} onClick={() => void save(take)}>
            Add clip
          </Button>
          <Button disabled={saving} onClick={resume}>
            Discard
          </Button>
        </div>
      ) : saved ? (
        <Button onClick={resume}>Resume preview</Button>
      ) : offline ? (
        <>
          <span>
            Run in the Studio checkout, then retry. Use --demo for body or --demo-face for expressions without a phone.
          </span>
          <code className="break-all select-text">{command}</code>
          <Button
            onClick={() => {
              setOffline(false);
              setStatus('Connecting…');
              retry((n) => n + 1);
            }}
          >
            Retry
          </Button>
        </>
      ) : invite ? (
        <>
          {invite.qr ? (
            // Local ephemeral PNG. Never send a pairing token to an image optimizer.
            // oxlint-disable-next-line next/no-img-element
            <img
              className="self-center"
              width={216}
              height={216}
              src={'data:image/png;base64,' + invite.qr}
              alt="Pair with Ekza Mirror"
            />
          ) : null}
          <span>
            Scan on the same Wi-Fi and choose Body or Face in Mirror, or paste the link in settings. The code refreshes
            every 2 minutes.
          </span>
          <Button
            onClick={() =>
              void navigator.clipboard.writeText(invite.url).then(
                () => setNotice('Link copied.'),
                () => setNotice('Clipboard unavailable.'),
              )
            }
          >
            Copy pairing link
          </Button>
        </>
      ) : recording ? (
        <Button variant="primary" onClick={stop}>
          {faceLive ? 'Stop face take' : 'Stop & add clip'} · {seconds}s
        </Button>
      ) : (
        <Button
          variant="primary"
          disabled={!live && !faceLive}
          onClick={() => {
            if (face.latest) {
              face.startCapture();
              setSeconds(0);
              setRecording(true);
              return;
            }
            const current = latest.current;
            if (!current) return;
            capture.current = { character: current.character, frames: [current.pose] };
            setSeconds(0);
            setRecording(true);
          }}
        >
          {faceLive ? 'Record face' : 'Record'} · up to 60s
        </Button>
      )}
      {notice ? <span>{notice}</span> : null}
    </aside>
  );
}
