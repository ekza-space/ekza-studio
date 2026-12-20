// Standalone local bridge. No MCP tools, project access, persistent key, or cloud service.
import { spawnSync } from 'node:child_process';
import { randomBytes, X509Certificate } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const faceDemo = process.argv.includes('--demo-face');
const demo = faceDemo || process.argv.includes('--demo');
const ip = Object.entries(networkInterfaces())
  .flatMap(([name, list]) =>
    (list ?? []).filter(
      (a) =>
        !a.internal &&
        a.family === 'IPv4' &&
        /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) &&
        (process.env.MIRROR_IP ? process.env.MIRROR_IP === a.address : !/^(utun|tun|docker|bridge|veth)/.test(name)),
    ),
  )
  .at(0)?.address;
if (!demo && !ip) throw new Error('Join Wi-Fi on a private IPv4 network, or use --demo for local playback.');

function credentials() {
  const dir = mkdtempSync(join(tmpdir(), 'ekza-live-'));
  try {
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    const result = spawnSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=Ekza Mirror',
      '-keyout',
      key,
      '-out',
      cert,
    ]);
    if (result.status !== 0) throw new Error('Live Link requires openssl on PATH.');
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let studio;
let phone;
let key;
let pin;
let expiry;

function notify(message) {
  if (studio?.readyState === WebSocket.OPEN) studio.send(JSON.stringify(message));
}

function invite() {
  clearTimeout(expiry);
  key = randomBytes(32).toString('hex');
  const url = 'ekzamirror://live/v1?ip=' + ip + '&pin=' + pin + '&key=' + key;
  const qr = spawnSync('qrencode', ['-t', 'PNG', '-s', '6', '-o', '-'], { input: url, timeout: 2500 });
  notify({ url, qr: qr.status === 0 ? qr.stdout.toString('base64') : null });
  expiry = setTimeout(invite, 120_000);
}

function forward(frame) {
  if (studio?.readyState === WebSocket.OPEN && studio.bufferedAmount < 16384) studio.send(frame);
}

function heartbeat(socket) {
  let alive = true;
  socket.on('pong', () => {
    alive = true;
  });
  socket.on('error', () => socket.terminate());
  const timer = setInterval(() => {
    if (!alive) return socket.terminate();
    alive = false;
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 5000);
  socket.on('close', () => clearInterval(timer));
}

if (!demo) {
  const tls = credentials();
  pin = new X509Certificate(tls.cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const server = createServer({ ...tls, minVersion: 'TLSv1.2' }, (_, res) => res.writeHead(404).end());
  const input = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  server.on('upgrade', (req, stream, head) => {
    if (
      !key ||
      phone ||
      req.headers.origin ||
      req.url !== '/v1' ||
      req.headers.authorization !== 'Bearer ' + key ||
      studio?.readyState !== WebSocket.OPEN
    )
      return stream.destroy();
    input.handleUpgrade(req, stream, head, (socket) => {
      key = undefined;
      clearTimeout(expiry);
      phone = socket;
      heartbeat(socket);
      notify({ paired: true });
      socket.send('ready');
      let start = Date.now();
      let count = 0;
      socket.on('message', (data, binary) => {
        if (phone !== socket) return;
        if (Date.now() - start >= 1000) {
          start = Date.now();
          count = 0;
        }
        if (!Buffer.isBuffer(data) || binary || ++count > 90) return socket.terminate();
        // Envelope distinguishes untrusted pose data from pairing/control messages.
        forward(JSON.stringify({ frame: data.toString() }));
      });
      socket.on('close', () => {
        if (phone !== socket) return;
        phone = undefined;
        if (studio?.readyState === WebSocket.OPEN) invite();
      });
    });
  });
  server.listen(47832, ip);
}

const browser = new WebSocketServer({
  host: '127.0.0.1',
  port: 47831,
  path: '/v1',
  maxPayload: 64,
  verifyClient: ({ origin, req }) =>
    !studio &&
    req.headers.host === '127.0.0.1:47831' &&
    ['http://localhost:3000', 'http://127.0.0.1:3000'].includes(origin),
});
browser.on('connection', (socket) => {
  studio = socket;
  heartbeat(socket);
  socket.on('message', () => socket.terminate());
  let timer;
  if (demo) {
    notify({ paired: true, demo: true });
    const start = performance.now();
    timer = setInterval(() => {
      const time = (performance.now() - start) / 1000;
      if (faceDemo) {
        const blink = Math.max(0, 1 - 18 * Math.abs(Math.sin(time * 1.5)));
        const face = {
          blinkLeft: blink,
          blinkRight: blink,
          aa: 0.4 + 0.4 * Math.sin(6 * time),
          oh: 0,
          ou: 0,
          happy: 0.5 + 0.5 * Math.sin(time * 2),
          sad: 0,
          surprised: 0,
        };
        forward(JSON.stringify({ frame: JSON.stringify({ time, face }) }));
        return;
      }
      const rotations = Array.from({ length: 22 }, () => [0, 0, 0, 1]);
      const angle = Math.sin(time * 3) * 0.55;
      rotations[7] = [0, 0, Math.sin(angle), Math.cos(angle)];
      forward(
        JSON.stringify({
          frame: JSON.stringify({ time, height: 1, position: [0.1 * Math.sin(time), 1, 0], rotations }),
        }),
      );
    }, 1000 / 30);
  } else invite();
  socket.on('close', () => {
    clearInterval(timer);
    clearTimeout(expiry);
    key = undefined;
    studio = undefined;
    phone?.terminate();
    phone = undefined;
  });
});
browser.on('listening', () =>
  process.stdout.write(
    'Live Link ' +
      (demo ? '(local demo)' : '(Wi-Fi)') +
      ' ready. Open http://localhost:3000/editor → File → Import → Mirror Live Link.\n',
  ),
);
