# 🩺 Queue Cure — Real-time Clinic Token Queue

A live token-queue system for small clinics, built for **Queue Cure '26**.
Two screens, one source of truth: the moment the receptionist taps **Call Next**,
every waiting-room screen updates instantly — no refresh, no shouting, no paper slips.

- **Receptionist screen** — add patients, set average consult time, call the next token.
- **Waiting room screen** — big "now serving" board + a personal "how long is my wait?" lookup.
- **Live sync** — powered by Socket.IO. Open both screens on any two devices and watch them stay in lockstep.

---

## Why this exists

76% of India's ~1.5 million clinics still run on paper tokens and memory. Patients wait
2–3 hours with zero visibility. This is a tiny, deployable system that fixes the core loop:
**issue a token → call the next one → tell everyone where they stand**, in real time, with
wait estimates based on how fast the doctor is *actually* moving today.

---

## Screens

| Route | Screen | Who uses it |
|---|---|---|
| `/receptionist.html` | Receptionist desk | Front-desk staff |
| `/waiting.html` | Waiting-room board | Patients (wall TV or their phone) |
| `/` | Launcher | Pick a screen |

---

## How the wait time is computed (real data, not hardcoded)

The estimate is **derived from observed consultation durations**, not a fixed number.

1. Every time **Call Next** is pressed, the server measures how long the *previous*
   consultation actually took (`now − calledAt`) and stores it.
2. The effective average is the **mean of the last 10 real consultations**, so it adapts
   to the doctor's pace through the day.
3. Before any real data exists, it falls back to the receptionist's configured default
   (8 min out of the box). The UI labels which source is live — **observed** vs **default**.

For a waiting patient at position *i* (0-indexed):

```
estimatedWait = remainingTimeOfCurrentConsult + i × effectiveAverage
```

The "remaining time of current consult" means the person at the front isn't quoted a
full slot when the doctor is already halfway through someone.

---

## Architecture

```
Browser screens  ──socket──▶  Node + Socket.IO server  ──▶  in-memory queue (single source of truth)
   (render only)   ◀─broadcast──   (all mutations here)
```

- The **server owns all state**. Clients never mutate a local copy — they only *render*
  whatever snapshot the server last broadcast. This is what keeps every screen correct.
- Every action (add / call next / set avg / remove / undo) runs to completion on Node's
  single-threaded event loop, then the **full state snapshot** is broadcast to all clients
  via `state:update`. One render path, no divergence.
- New or reconnecting screens get the current snapshot immediately on `connection`, so a
  dropped phone catches up the instant it reconnects.

See [`docs/socket-event-diagram.svg`](docs/socket-event-diagram.svg) for the full event flow,
and [`docs/thought-process.md`](docs/thought-process.md) for concurrency and edge-case reasoning.

---

## Socket events

| Event | Direction | Payload | Effect |
|---|---|---|---|
| `state:update` | server → all clients | full snapshot | Every screen re-renders. Sent on connect and after every mutation. |
| `patient:add` | client → server | `{ name }` | Issues the next token, appends to the queue. |
| `queue:callNext` | client → server | `{}` | Records the finished consult's real duration, promotes the next token. |
| `config:setAvgTime` | client → server | `{ minutes }` | Sets the fallback average (1–180). |
| `patient:remove` | client → server | `{ token }` | Removes a no-show from the queue. |
| `queue:undo` | client → server | `{}` | Reverts the last Call Next (misclick recovery). |

All client → server events support an **acknowledgement callback** so the desk gets instant
confirmation (e.g. "Now serving token 12").

### Snapshot shape (`state:update`)

```json
{
  "nowServing": { "token": 12, "name": "Asha", "calledAt": 1719200000000 },
  "waiting": [
    { "token": 13, "name": "Bilal", "position": 1, "aheadCount": 0, "estWaitMin": 3 }
  ],
  "waitingCount": 1,
  "avgMin": 6.4,
  "avgSource": "observed",
  "defaultAvgMin": 8,
  "completedCount": 11,
  "lastToken": 13,
  "canUndo": true,
  "version": 42,
  "serverTime": 1719200000000
}
```

---

## Run locally

Requires Node.js 18+.

```bash
npm install
npm start
```

Then open:

- Receptionist → http://localhost:3000/receptionist.html
- Waiting room → http://localhost:3000/waiting.html

Open both in separate tabs (or two devices on the same machine) to see the live sync.

---

## Deploy (free, WebSocket-friendly)

Any host that supports persistent WebSocket connections works. **Render** is the simplest:

1. Push this folder to a GitHub repo.
2. On [Render](https://render.com) → **New → Web Service** → connect the repo.
3. Settings:
   - **Build command:** `npm install`
   - **Start command:** `npm start`
   - Environment: Node. (The server reads `process.env.PORT` automatically.)
4. Deploy. Your live links become `https://<your-app>.onrender.com/receptionist.html` and `/waiting.html`.

> Railway, Fly.io, and Glitch work the same way — they all support Socket.IO out of the box.
> Plain static hosts (GitHub Pages, Netlify) will **not** work because they can't run the Node socket server.

---

## Testing

An end-to-end suite spins up the real server and drives it with two real Socket.IO clients
(no mocks), asserting on each client's locally-mirrored state — exactly how a browser sees it.

```bash
npm install socket.io-client --no-save
node test_verify.js
```

Covers: live propagation to both screens, FIFO ordering, real-data wait math, the default→observed
switch, no-show removal, undo, draining to empty, calling on an empty queue, and two simultaneous
Call Next clicks. **31/31 pass.**

---

## Project structure

```
queue-cure/
├── server.js              # Express + Socket.IO, in-memory state, wait-time engine
├── package.json
├── test_verify.js         # End-to-end socket verification (31 checks)
├── public/
│   ├── index.html         # Launcher
│   ├── receptionist.html  # Desk screen
│   ├── waiting.html       # Waiting-room board
│   ├── css/styles.css
│   └── js/
│       ├── receptionist.js
│       └── waiting.js
└── docs/
    ├── socket-event-diagram.svg      # Submission: socket event diagram
    ├── socket-event-diagram.mermaid  # Editable Mermaid source
    └── thought-process.md            # Submission: design / concurrency / edge cases
```

---

## How this maps to the evaluation criteria

| Criteria | Weight | Where it lives |
|---|---|---|
| Live queue updates across both screens without refresh | 40% | Single-source-of-truth server + `state:update` broadcast on every mutation; verified by tests #1–#4. |
| Wait time computed from real data — not hardcoded | 25% | Rolling mean of observed consult durations with default fallback; `avgSource` flag; tests #3–#4. |
| Receptionist screen is fast and mistake-proof | 20% | Auto-token assignment, big Call Next, keyboard shortcuts, debounce, disabled/empty states, undo, remove. |
| Thought process addresses concurrency and edge cases | 15% | [`docs/thought-process.md`](docs/thought-process.md) + concurrency test #8. |

---

## Tech

Node.js · Express · Socket.IO · vanilla HTML/CSS/JS (zero frontend build step). In-memory
state keeps the demo simple and makes the concurrency story clean and easy to reason about.

## License

MIT
