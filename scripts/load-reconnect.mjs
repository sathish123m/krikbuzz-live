import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';

const local = 'http://127.0.0.1:4000';
const timeout = 30_000;
const stats = () => ({ clientsCompleted: 0, gaps: 0, duplicates: 0, errors: 0 });
const summary = {
  generatedAt: new Date().toISOString(),
  baseUrl: null,
  nodeVersion: process.version,
  clients: 0,
  simulatedCount: 0,
  baseSeq: 0,
  finalSeq: 0,
  liveDelivery: stats(),
  reconnectReplay: { ...stats(), expectedFrames: 0, minReceived: 0, maxReceived: 0 },
  latencyMs: { p50: null, p95: null, max: null },
  restConverged: false,
  passed: false,
};
function check(value) {
  if (!value) throw new Error('Check failed');
}
function integer(name, fallback, min, max) {
  const value = process.env[name] ?? String(fallback);
  check(/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max);
  return Number(value);
}
function watch(origin, afterSeq, replay) {
  const url = new URL('/ws', origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.search = new URLSearchParams({ matchId: 'demo', afterSeq: String(afterSeq) });
  const started = performance.now();
  const socket = new WebSocket(url);
  const client = {
    socket,
    last: afterSeq,
    count: 0,
    ready: null,
    latency: null,
    pong: false,
    closing: false,
    closed: false,
    gaps: 0,
    duplicates: 0,
    errors: 0,
  };
  socket.onmessage = ({ data }) => {
    try {
      const frame = JSON.parse(data);
      if (frame.type === 'ball') {
        const seq = frame.ball.seq;
        check(Number.isSafeInteger(seq) && seq > 0);
        client.count++;
        if (seq <= client.last) client.duplicates++;
        else client.gaps += seq - client.last - 1;
        client.last = Math.max(seq, client.last);
        if (replay !== (client.ready === null)) client.errors++;
      } else if (frame.type === 'ready') {
        check(client.ready === null && frame.matchId === 'demo' && frame.lastSeq === client.last);
        client.ready = frame.lastSeq;
        client.latency = performance.now() - started;
      } else if (frame.type === 'pong') client.pong = true;
      else check(frame.type === 'chat' || frame.type === 'commentary');
    } catch {
      client.errors++;
    }
  };
  socket.onerror = () => client.errors++;
  socket.onclose = () => {
    client.closed = true;
    if (!client.closing) client.errors++;
  };
  return client;
}
async function until(clients, condition) {
  const deadline = performance.now() + timeout;
  while (!clients.every(condition)) {
    check(!clients.some((c) => c.errors) && performance.now() < deadline);
    await delay(10);
  }
}
async function closeAll(clients) {
  for (const c of clients) {
    c.closing = true;
    c.socket.close();
  }
  const deadline = performance.now() + 5000;
  while (clients.some((c) => !c.closed) && performance.now() < deadline) await delay(10);
  for (const c of clients) if (!c.closed) c.errors++;
}
function collect(clients, phase, readySeq, finalSeq) {
  for (const c of clients) {
    const gaps = c.gaps + Math.max(0, finalSeq - c.last);
    phase.gaps += gaps;
    phase.duplicates += c.duplicates;
    phase.errors += c.errors;
    if (
      !gaps &&
      !c.duplicates &&
      !c.errors &&
      c.pong &&
      c.ready === readySeq &&
      c.count === finalSeq - summary.baseSeq &&
      c.last === finalSeq
    )
      phase.clientsCompleted++;
  }
}
async function json(origin, path, body, token) {
  const r = await fetch(new URL(`/api${path}`, origin), {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: {
      ...(body && { 'Content-Type': 'application/json' }),
      ...(token && { Authorization: `Bearer ${token}` }),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  check(r.ok);
  return r.json();
}
async function restMatches(origin, simulatedMatch) {
  const path = '/matches/demo';
  const { match, cycle, score } = await json(origin, path);
  let seq = 0,
    latestCycle = 1,
    runs = 0,
    wickets = 0,
    legalBalls = 0,
    lastInnings;
  // No cycle filter: seq is match-global, including on subsequent pages.
  for (;;) {
    const { balls } = await json(origin, `${path}/balls?limit=200${seq ? `&afterSeq=${seq}` : ''}`);
    for (const b of balls) {
      if (b.seq !== ++seq || seq > summary.finalSeq) return false;
      latestCycle = Math.max(latestCycle, b.cycle);
      lastInnings = b.innings;
      if (b.cycle === cycle && b.innings === match.currentInnings) {
        runs += b.runsOffBat + b.extraRuns;
        wickets += Number(b.isWicket);
        legalBalls += Number(b.isLegal);
      }
    }
    if (balls.length < 200) break;
  }
  return (
    seq === summary.finalSeq &&
    match.id === 'demo' &&
    cycle === latestCycle &&
    (!seq || lastInnings === match.currentInnings) &&
    (!simulatedMatch ||
      (simulatedMatch.status === match.status &&
        simulatedMatch.currentInnings === match.currentInnings)) &&
    score.innings === match.currentInnings &&
    score.runs === runs &&
    score.wickets === wickets &&
    score.legalBalls === legalBalls &&
    score.overs === `${Math.floor(legalBalls / 6)}.${legalBalls % 6}` &&
    score.runRate === (legalBalls ? Math.round((runs / (legalBalls / 6)) * 100) / 100 : 0)
  );
}

let out,
  phase = summary.liveDelivery;
try {
  const args = process.argv.slice(2);
  out = parseArgs({
    args: args[0] === '--' ? args.slice(1) : args,
    options: { out: { type: 'string' } },
  }).values.out;
  const origin = new URL(process.env.BASE_URL ?? local);
  check(
    ['http:', 'https:'].includes(origin.protocol) &&
      !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash &&
      origin.pathname === '/',
  );
  check(
    ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) ||
      process.env.ALLOW_REMOTE === '1',
  );
  if (origin.origin === local) summary.baseUrl = local;
  summary.clients = integer('CLIENTS', 50, 1, 200);
  const count = integer('SIMULATE', 0, 0, 300);
  if (count) check(process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD);
  const probe = watch(origin, 0, true);
  try {
    await until([probe], (c) => c.ready !== null);
    check(!probe.gaps && !probe.duplicates && !probe.errors);
    summary.baseSeq = summary.finalSeq = probe.ready;
  } finally {
    await closeAll([probe]);
  }
  check(!probe.errors);

  let simulatedMatch;
  for (const replay of [false, true]) {
    phase = replay ? summary.reconnectReplay : summary.liveDelivery;
    const clients = [];
    try {
      for (let i = 0; i < summary.clients; i++)
        clients.push(watch(origin, summary.baseSeq, replay));
      await until(clients, (c) => c.ready !== null);
      if (!replay) {
        check(clients.every((c) => c.ready === summary.baseSeq));
        const ms = clients.map((c) => c.latency).sort((a, b) => a - b);
        const percentile = (p) => Number(ms[Math.ceil(ms.length * p) - 1].toFixed(2));
        summary.latencyMs = { p50: percentile(0.5), p95: percentile(0.95), max: percentile(1) };
        if (count) {
          const { token } = await json(origin, '/auth/login', {
            email: process.env.ADMIN_EMAIL,
            password: process.env.ADMIN_PASSWORD,
          });
          check(typeof token === 'string' && token.length);
          const result = await json(origin, '/matches/demo/simulate', { count }, token);
          check(
            result.balls.length > 0 &&
              result.balls.length <= count &&
              (result.balls.length === count || result.completed),
          );
          check(result.balls.every((b, i) => b.seq === summary.baseSeq + i + 1));
          summary.simulatedCount = result.balls.length;
          summary.finalSeq += result.balls.length;
          simulatedMatch = result.match;
        }
        summary.reconnectReplay.expectedFrames = summary.simulatedCount;
      }
      // All writes have returned. A pong is an ordered barrier after queued frames.
      for (const c of clients) c.socket.send('{"type":"ping"}');
      await until(clients, (c) => c.pong);
    } finally {
      await closeAll(clients);
      collect(clients, phase, replay ? summary.finalSeq : summary.baseSeq, summary.finalSeq);
      if (replay && clients.length) {
        phase.minReceived = Math.min(...clients.map((c) => c.count));
        phase.maxReceived = Math.max(...clients.map((c) => c.count));
      }
    }
    check(phase.clientsCompleted === summary.clients);
  }
  summary.restConverged = await restMatches(origin, simulatedMatch);
  summary.passed = summary.restConverged;
} catch {
  phase.errors++;
}
if (out) {
  try {
    await writeFile(out, JSON.stringify(summary, null, 2) + '\n');
  } catch {
    summary.passed = false;
  }
}
console.log(JSON.stringify(summary, null, 2));
if (!summary.passed) process.exitCode = 1;
