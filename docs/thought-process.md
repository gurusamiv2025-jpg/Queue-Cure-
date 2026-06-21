# Queue Cure '26 — Thought Process Sheet

**Project:** Queue Cure — real-time clinic token queue
**Stack:** Node.js · Express · Socket.IO · vanilla HTML/CSS/JS · in-memory state

---

## 1. The problem, reduced to its core loop

A clinic queue is really just three repeating actions: **issue a token**, **call the next
one**, and **keep everyone informed about where they stand**. Paper tokens fail at the third
step — patients have no visibility, so they hover near the desk and the receptionist fields
the same "how long more?" question all day.

So the design goal was narrow and sharp: make "call next" instantly and correctly visible
on every screen, and replace the guessed wait with one grounded in how fast the doctor is
actually moving today. Everything else (auth, records, multi-clinic) is out of scope for the
demo and deliberately left out to keep the real-time and concurrency story clean.

---

## 2. The one decision everything hangs on: a single source of truth

The server holds the entire queue in memory and is the **only** thing allowed to change it.
Clients never mutate a local copy of the queue. They emit an intent (`patient:add`,
`queue:callNext`, …), the server mutates state, and then the server broadcasts the **full
resulting snapshot** to every connected screen. Each client's only job is to render the last
snapshot it received.

This is the decision that makes "live across both screens without refresh" correct rather
than merely likely:

- **No divergence.** There is exactly one render path (`state:update`). A receptionist tab,
  a second receptionist tab, and ten waiting-room TVs all draw from the identical snapshot.
  There is no scenario where two screens disagree, because none of them is computing state
  locally — they're all mirrors of the same server object.
- **No partial updates.** I broadcast the whole snapshot, not deltas like "token 12 called."
  Deltas are smaller but force every client to apply them in the exact same order to stay
  consistent; a single dropped or reordered delta corrupts a screen until refresh. Full
  snapshots are idempotent — applying the latest one always lands a client in the correct
  state regardless of what it missed. For a clinic-sized payload this is a trivial cost.
- **Free reconnection recovery.** On every `connection` the server immediately sends the
  current snapshot. A patient whose phone slept through three "call next" events is fully
  caught up the instant it reconnects, with no special replay logic.

---

## 3. Wait time from real data, not a hardcoded number

The estimate is derived from **observed consultation durations**, measured live:

1. `nowServing` records `calledAt` (a timestamp) when a patient is called.
2. On the next **Call Next**, the server computes `Date.now() − calledAt` — the real length
   of the consultation that just finished — and stores it.
3. The effective average is the **mean of the last 10 real consultations**, so it tracks the
   doctor's actual pace and adapts as the day speeds up or slows down.
4. Before any real data exists, it falls back to the receptionist's configurable default
   (8 min). The snapshot carries an `avgSource` flag (`"default"` vs `"observed"`) and the UI
   shows which is live, so the number is never a black box.

For a waiting patient at position *i* (0-indexed from the front):

```
estimatedWait(i) = remainingTimeOfCurrentConsult + i × effectiveAverage
remainingTimeOfCurrentConsult = max(0, effectiveAverage − timeAlreadyInConsult)
```

The `remaining` term matters: the person at the front shouldn't be quoted a full slot when
the doctor is already six minutes into the current patient. Computing this on the server (not
the client) keeps every screen's math identical and in one place.

**Why a rolling window of 10 rather than an all-day mean:** an all-day average is sluggish —
a slow morning keeps inflating estimates into a fast afternoon. A short trailing window
reflects current conditions while still smoothing out one unusually long consult.

---

## 4. Concurrency analysis

This is a multi-client, event-driven system, so it's worth being explicit about what can and
can't go wrong.

### 4.1 Node's event loop serializes all mutations

Every state change runs inside a single synchronous handler on Node's single-threaded event
loop. Two events never execute *simultaneously* — they are queued and run one after another to
completion. So a mutation like "shift the next token off the queue and set it as nowServing"
is effectively atomic: no other handler can interleave halfway through it. This removes an
entire class of race conditions that you would have to lock against in a multi-threaded server.

### 4.2 Two receptionists clicking "Call Next" at the same instant

This is the headline concurrency case, and it's covered by an automated test. Two desk tabs
each emit `queue:callNext` in the same tick. The event loop processes them **sequentially**:

- Call A shifts token *n* into `nowServing` and broadcasts.
- Call B then runs against the already-updated state, shifts token *n+1*, and broadcasts.

The result is deterministic: two distinct patients are advanced, **FIFO order is preserved,
nobody is skipped, and nobody is served twice.** The losing click simply advances the queue by
one more — which is exactly what a human would expect from two near-simultaneous presses. The
final broadcast leaves every screen identical. (Verified: test #8.)

### 4.3 Accidental double-click by one receptionist

Distinct from the case above: here the intent is a single advance, so two rapid fires would
over-advance. The client guards this with a **debounce lock** — the Call Next button disables
itself the moment it's pressed and re-enables only on the server's acknowledgement (with a
1.2s safety release if no ack arrives). And because misclicks still happen, **Undo** reverts
the last call: it restores the previously-served patient and pushes the wrongly-called one back
to the front of the queue, also rolling back the duration sample and "seen" count that call
recorded.

### 4.4 Ordering and late joiners

Socket.IO guarantees in-order delivery per connection, and each broadcast is a complete
snapshot, so a client can't be left in a stale-but-plausible state. A screen that connects
mid-session, or reconnects after a drop, is handed the current snapshot on `connection` and is
immediately correct — no replay, no refresh.

---

## 5. Edge cases considered

| Case | Handling |
|---|---|
| **Call Next on an empty queue** | No-op on the waiting list; if someone was being served, the room cleanly returns to "idle" with `nowServing = null`. Never throws. (Test #7.) |
| **Call Next while serving someone but none waiting** | Records the finished consult's duration, then empties `nowServing`. The "seen today" count still increments. |
| **No-show** | Receptionist removes the token; it's filtered out of the queue and every screen updates. Wait estimates for everyone behind it shrink immediately. |
| **Misclicked Call Next** | Undo restores prior state and rolls back the recorded duration + seen count. |
| **Patient looks up a token already seen** | Waiting screen distinguishes "already seen/removed" from "not issued yet" using `lastToken`, instead of a confusing blank. |
| **Patient looks up a not-yet-issued token** | Told the token isn't issued yet — check with reception. |
| **First patients of the day (no real data)** | Falls back to the configurable default average; UI labels it as an estimate, not observed. |
| **Absurd consultation duration** (desk left open overnight) | Durations over 4 hours are rejected as outliers so one stale sample can't poison the rolling average. |
| **Mid-consultation wait quote** | Front-of-line estimate subtracts time already spent with the current patient, so it doesn't double-count. |
| **Reconnect after network drop** | Full snapshot pushed on reconnect; screen self-heals with no refresh. |
| **Empty / very long patient name** | Names are trimmed, capped at 40 chars, and HTML-escaped before render (no markup injection on the board). Name is optional — walk-ins are supported. |
| **Invalid average input** | Server rejects anything outside 1–180 minutes; the desk shows a hint instead of corrupting estimates. |

---

## 6. Making the receptionist screen fast and mistake-proof

The desk is the high-pressure surface, so the choices there are about removing friction and
foreclosing errors:

- **Token numbers are assigned automatically** — the receptionist can't fat-finger a duplicate
  or out-of-order number.
- **One giant Call Next button**, plus keyboard shortcuts (`N` or `Space` to call next, `Enter`
  to add, `Ctrl/Cmd+Z` to undo) so a fast desk barely touches the mouse.
- **States are explicit:** the button disables and relabels itself when the queue is empty, so
  there's no ambiguity about whether a press did anything.
- **Instant feedback** via acknowledgement toasts ("Now serving token 12") confirms the action
  registered — important when the desk and the wall screen are different monitors.
- **Undo and Remove** turn the two most common human errors (misclick, no-show) into one-tap
  recoveries rather than dead ends.
- A **live "in consultation" timer** gives the receptionist ambient awareness of how long the
  current patient has been in, without having to watch a clock.

---

## 7. Trade-offs and what I'd build next

- **In-memory state** was a deliberate choice: it keeps the concurrency model trivial to reason
  about and the demo dependency-free. The cost is that a server restart clears the queue. For a
  real clinic I'd persist to SQLite (or Redis) on each mutation and rehydrate on boot — the
  snapshot shape is already a clean serialization boundary, so this is an additive change.
- **Single server instance.** The "event loop serializes everything" guarantee holds for one
  process. To run multiple instances behind a load balancer I'd add the Socket.IO Redis adapter
  so broadcasts fan out across instances, and move the authoritative state into Redis with
  atomic operations for the call-next pop. The client contract (`state:update`) wouldn't change.
- **No auth.** Fine for a kiosk/LAN demo; a real deployment would gate the receptionist screen.
- **Per-patient identity** is intentionally lightweight (a token, optional name). Adding phone
  numbers would enable SMS "you're next" alerts — a natural follow-on that reuses the exact
  same queue events.

The throughline: keep one authoritative copy of the truth, broadcast it whole, and let every
screen be a dumb, always-correct mirror. That single principle is what makes the live sync
reliable and the concurrency reasoning short.
