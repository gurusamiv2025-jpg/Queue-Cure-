/* Receptionist client — emits actions, renders whatever the server broadcasts. */
(function () {
  const socket = io();

  const $ = (id) => document.getElementById(id);
  const conn = $('conn');
  const servingEl = $('serving');
  const servingToken = $('servingToken');
  const servingName = $('servingName');
  const servingElapsed = $('servingElapsed');
  const callBtn = $('callNext');
  const undoBtn = $('undo');
  const statWaiting = $('statWaiting');
  const statSeen = $('statSeen');
  const statAvg = $('statAvg');
  const statAvgCap = $('statAvgCap');
  const queueList = $('queueList');
  const queueEmpty = $('queueEmpty');
  const addForm = $('addForm');
  const nameInput = $('name');
  const avgForm = $('avgForm');
  const avgInput = $('avg');
  const toast = $('toast');

  let latest = null;          // last snapshot from server
  let callLocked = false;     // debounce guard against double Call Next
  let avgEdited = false;      // don't stomp the avg input while typing

  // ---- Connection status -------------------------------------------------
  socket.on('connect', () => { conn.classList.add('connected'); conn.innerHTML = '<span class="live"></span> live'; });
  socket.on('disconnect', () => { conn.classList.remove('connected'); conn.innerHTML = '<span class="live"></span> reconnecting…'; });

  // ---- Single render path -------------------------------------------------
  socket.on('state:update', (s) => { latest = s; render(s); });

  function render(s) {
    // Now serving
    if (s.nowServing) {
      servingEl.classList.remove('idle');
      servingToken.textContent = s.nowServing.token;
      servingName.textContent = s.nowServing.name || '';
    } else {
      servingEl.classList.add('idle');
      servingToken.textContent = '—';
      servingName.textContent = s.waitingCount ? '' : 'Idle';
    }

    // Stats
    statWaiting.textContent = s.waitingCount;
    statSeen.textContent = s.completedCount;
    statAvg.textContent = s.avgMin + 'm';
    statAvg.classList.toggle('obs', s.avgSource === 'observed');
    statAvg.classList.toggle('def', s.avgSource === 'default');
    statAvgCap.textContent = s.avgSource === 'observed' ? 'Avg (observed)' : 'Avg (default)';

    // Buttons
    callBtn.disabled = s.waitingCount === 0 && !s.nowServing;
    callBtn.textContent = '';
    if (s.waitingCount === 0) {
      callBtn.innerHTML = (s.nowServing ? 'Finish — no one waiting' : 'Queue empty');
    } else {
      callBtn.innerHTML = 'Call Next Patient &nbsp;<span class="kbd">(Space / N)</span>';
    }
    undoBtn.disabled = !s.canUndo;

    // Avg input placeholder reflects current default (only if untouched)
    if (!avgEdited && document.activeElement !== avgInput) {
      avgInput.value = s.defaultAvgMin;
    }

    // Queue list
    queueList.innerHTML = '';
    if (s.waiting.length === 0) {
      queueEmpty.style.display = 'block';
    } else {
      queueEmpty.style.display = 'none';
      s.waiting.forEach((p, i) => {
        const li = document.createElement('li');
        li.className = 'queue-item' + (i === 0 ? ' next' : '');
        li.innerHTML =
          '<div class="tk">' + p.token + '</div>' +
          '<div class="meta"><div class="nm">' + (escapeHtml(p.name) || 'Walk-in') +
          (i === 0 ? ' <span class="badge-next">NEXT</span>' : '') + '</div>' +
          '<div class="sub">' + p.aheadCount + ' ahead</div></div>' +
          '<div class="wait">~' + p.estWaitMin + ' min</div>' +
          '<button class="btn-danger-ghost" data-token="' + p.token + '" title="Remove (no-show)">Remove</button>';
        queueList.appendChild(li);
      });
    }

    updateElapsed();
  }

  // Live "elapsed" ticker for the current consultation.
  function updateElapsed() {
    if (!latest || !latest.nowServing) { servingElapsed.textContent = ''; return; }
    const secs = Math.max(0, Math.floor((Date.now() - latest.nowServing.calledAt) / 1000));
    const mm = String(Math.floor(secs / 60)).padStart(2, '0');
    const ss = String(secs % 60).padStart(2, '0');
    servingElapsed.textContent = 'In consultation · ' + mm + ':' + ss;
  }
  setInterval(updateElapsed, 1000);

  // ---- Actions ------------------------------------------------------------
  function callNext() {
    if (callLocked || callBtn.disabled) return;
    callLocked = true;
    callBtn.disabled = true;
    socket.emit('queue:callNext', {}, (res) => {
      callLocked = false;
      if (res && res.called) showToast('Now serving token ' + res.called.token);
      else if (res && res.emptied) showToast('Queue cleared — no one waiting');
    });
    // Safety: release the lock even if no ack arrives.
    setTimeout(() => { callLocked = false; }, 1200);
  }
  callBtn.addEventListener('click', callNext);

  undoBtn.addEventListener('click', () => {
    socket.emit('queue:undo', {}, (res) => {
      if (res && res.ok) showToast('Undid last call'); else showToast('Nothing to undo');
    });
  });

  addForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    socket.emit('patient:add', { name }, (res) => {
      if (res && res.ok) showToast('Added token ' + res.token + (name ? ' · ' + name : ''));
    });
    nameInput.value = '';
    nameInput.focus();
  });

  avgInput.addEventListener('input', () => { avgEdited = true; });
  avgForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const minutes = Number(avgInput.value);
    socket.emit('config:setAvgTime', { minutes }, (res) => {
      avgEdited = false;
      if (res && res.ok) showToast('Default avg set to ' + minutes + ' min');
      else showToast('Enter 1–180 minutes');
    });
  });

  // Remove (event delegation)
  queueList.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-token]');
    if (!btn) return;
    const token = Number(btn.getAttribute('data-token'));
    socket.emit('patient:remove', { token }, (res) => {
      if (res && res.ok) showToast('Removed token ' + token);
    });
  });

  // ---- Keyboard shortcuts -------------------------------------------------
  document.addEventListener('keydown', (e) => {
    const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);
    if ((e.key === 'n' || e.key === 'N' || e.code === 'Space') && !typing) {
      e.preventDefault();
      callNext();
    }
    if ((e.ctrlKey || e.metaKey) && (e.key === 'z' || e.key === 'Z')) {
      e.preventDefault();
      if (!undoBtn.disabled) undoBtn.click();
    }
  });

  // ---- Helpers ------------------------------------------------------------
  let toastTimer = null;
  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 2200);
  }
  function escapeHtml(str) {
    return String(str || '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  nameInput.focus();
})();
