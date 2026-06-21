/**
 * Queue Cure '26 — Real-time clinic token queue
 * -------------------------------------------------
 * A single Node process is the ONE source of truth for the queue.
 * Every mutation (add patient, call next, set avg time, remove, undo)
 * runs to completion on the single-threaded event loop, then the FULL
 * resulting state is broadcast to every connected screen. Clients never
 * mutate their own copy — they only render whatever the server last sent.
 * That is what makes "no-refresh live sync" correct even with many tabs.
 */

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// In-memory state — the single source of truth
// ---------------------------------------------------------------------------
const state = {
  nowServing: null,        // { token, name, calledAt } | null
  waiting: [],             // [{ token, name, addedAt }] — FIFO
  lastToken: 0,            // monotonically increasing token counter
  defaultAvgMs: 8 * 60000, // receptionist-set fallback (8 min default)
  servedDurationsMs: [],   // real, observed consultation durations
  completedCount: 0,
  version: 0,              // bumped on every mutation (ordering / debug aid)
};

// Keep the last call so the receptionist can UNDO a mis-click.
let lastCallSnapshot = null;

// ---------------------------------------------------------------------------
// Wait-time engine — computed from REAL data, never hardcoded
// ---------------------------------------------------------------------------
const RECENT_WINDOW = 10; // average over the last N consultations (adapts to pace)

function effectiveAvgMs() {
  const d = state.servedDurationsMs;
  if (d.length === 0) return state.defaultAvgMs;
  const recent = d.slice(-RECENT_WINDOW);
  const sum = recent.reduce((a, b) => a + b, 0);
  return Math.round(sum / recent.length);
}

function snapshot() {
  const avgMs = effectiveAvgMs();

  let elapsedCurrentMs = 0;
  if (state.nowServing) {
    elapsedCurrentMs = Math.max(0, Date.now() - state.nowServing.calledAt);
  }
  const remainingCurrentMs = state.nowServing
    ? Math.max(0, avgMs - elapsedCurrentMs)
    : 0;

  const waiting = state.waiting.map((p, idx) => {
    const estWaitMs = remainingCurrentMs + idx * avgMs;
    return {
      token: p.token,
      name: p.name,
      position: idx + 1,
      aheadCount: idx,
      estWaitMs,
      estWaitMin: Math.round(estWaitMs / 60000),
    };
  });

  return {
    nowServing: state.nowServing
      ? { token: state.nowServing.token, name: state.nowServing.name, calledAt: state.nowServing.calledAt }
      : null,
    waiting,
    waitingCount: waiting.length,
    avgMs,
    avgMin: +(avgMs / 60000).toFixed(1),
    avgSource: state.servedDurationsMs.length === 0 ? 'default' : 'observed',
    defaultAvgMin: +(state.defaultAvgMs / 60000).toFixed(1),
    completedCount: state.completedCount,
    lastToken: state.lastToken,
    canUndo: lastCallSnapshot !== null,
    version: state.version,
    serverTime: Date.now(),
  };
}

function broadcast() {
  state.version += 1;
  io.emit('state:update', snapshot());
}

// ---------------------------------------------------------------------------
// Mutations — each is atomic by virtue of the single-threaded event loop.
// ---------------------------------------------------------------------------
function addPatient(rawName) {
  const name = String(rawName || '').trim().slice(0, 40);
  state.lastToken += 1;
  const patient = { token: state.lastToken, name, addedAt: Date.now() };
  state.waiting.push(patient);
  return patient;
}

function callNext() {
  if (state.nowServing) {
    const durationMs = Date.now() - state.nowServing.calledAt;
    if (durationMs > 0 && durationMs < 4 * 60 * 60000) {
      state.servedDurationsMs.push(durationMs);
    }
    state.completedCount += 1;
  }

  lastCallSnapshot = {
    previousNowServing: state.nowServing,
    hadServed: !!state.nowServing,
  };

  if (state.waiting.length === 0) {
    state.nowServing = null;
    return { called: null, emptied: true };
  }

  const next = state.waiting.shift();
  state.nowServing = { token: next.token, name: next.name, calledAt: Date.now() };
  return { called: state.nowServing, emptied: false };
}

function undoLastCall() {
  if (!lastCallSnapshot) return false;

  if (state.nowServing) {
    state.waiting.unshift({
      token: state.nowServing.token,
      name: state.nowServing.name,
      addedAt: Date.now(),
    });
  }
  state.nowServing = lastCallSnapshot.previousNowServing;
  if (lastCallSnapshot.hadServed) {
    state.servedDurationsMs.pop();
    state.completedCount = Math.max(0, state.completedCount - 1);
  }
  lastCallSnapshot = null;
  return true;
}

function removePatient(token) {
  const before = state.waiting.length;
  state.waiting = state.waiting.filter((p) => p.token !== token);
  return state.waiting.length !== before;
}

function setAvgMinutes(min) {
  const m = Number(min);
  if (!Number.isFinite(m) || m <= 0 || m > 180) return false;
  state.defaultAvgMs = Math.round(m * 60000);
  return true;
}

// ---------------------------------------------------------------------------
// Socket wiring
// ---------------------------------------------------------------------------
io.on('connection', (socket) => {
  socket.emit('state:update', snapshot());

  socket.on('patient:add', (payload, ack) => {
    const patient = addPatient(payload && payload.name);
    broadcast();
    if (typeof ack === 'function') ack({ ok: true, token: patient.token });
  });

  socket.on('queue:callNext', (_payload, ack) => {
    const result = callNext();
    broadcast();
    if (typeof ack === 'function') ack({ ok: true, called: result.called, emptied: result.emptied });
  });

  socket.on('queue:undo', (_payload, ack) => {
    const ok = undoLastCall();
    if (ok) broadcast();
    if (typeof ack === 'function') ack({ ok });
  });

  socket.on('patient:remove', (payload, ack) => {
    const ok = removePatient(payload && payload.token);
    if (ok) broadcast();
    if (typeof ack === 'function') ack({ ok });
  });

  socket.on('config:setAvgTime', (payload, ack) => {
    const ok = setAvgMinutes(payload && payload.minutes);
    if (ok) broadcast();
    if (typeof ack === 'function') ack({ ok });
  });
});

const ticker = setInterval(() => {
  if (state.nowServing) io.emit('state:update', snapshot());
}, 15000);
if (ticker.unref) ticker.unref();

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log('Queue Cure running on http://localhost:' + PORT);
    console.log('  Receptionist : http://localhost:' + PORT + '/receptionist.html');
    console.log('  Waiting room : http://localhost:' + PORT + '/waiting.html');
  });
}

module.exports = { app, server, io, _state: state, _snapshot: snapshot };
