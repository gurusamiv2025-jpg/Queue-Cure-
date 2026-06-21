/* Waiting-room client — read-only board + personal token lookup. */
(function () {
  const socket = io();
  const $ = (id) => document.getElementById(id);

  const conn = $('conn');
  const nowToken = $('nowToken');
  const nowName = $('nowName');
  const statWaiting = $('statWaiting');
  const statAvg = $('statAvg');
  const statAvgCap = $('statAvgCap');
  const statSeen = $('statSeen');
  const lookupForm = $('lookupForm');
  const tokInput = $('tok');
  const you = $('you');
  const youToken = $('youToken');
  const youAhead = $('youAhead');
  const youWait = $('youWait');
  const youStatus = $('youStatus');

  let myToken = null;     // token the patient is tracking
  let latest = null;
  let prevServingToken = null;

  socket.on('connect', () => { conn.classList.add('connected'); conn.innerHTML = '<span class="live"></span> live'; });
  socket.on('disconnect', () => { conn.classList.remove('connected'); conn.innerHTML = '<span class="live"></span> reconnecting…'; });

  socket.on('state:update', (s) => {
    latest = s;
    render(s);
  });

  function render(s) {
    // Board
    const serving = s.nowServing ? s.nowServing.token : null;
    nowToken.textContent = serving != null ? serving : '—';
    nowName.textContent = s.nowServing ? (s.nowServing.name || '') : (s.waitingCount ? 'Please wait…' : 'No one in queue');

    // Flash the board when the called token changes.
    if (serving !== prevServingToken) {
      nowToken.animate(
        [{ transform: 'scale(1)' }, { transform: 'scale(1.08)' }, { transform: 'scale(1)' }],
        { duration: 600, easing: 'ease-out' }
      );
      prevServingToken = serving;
    }

    statWaiting.textContent = s.waitingCount;
    statAvg.textContent = s.avgMin + 'm';
    statAvgCap.textContent = s.avgSource === 'observed' ? 'Avg wait (observed)' : 'Avg wait (est.)';
    statSeen.textContent = s.completedCount;

    renderYou(s);
  }

  function renderYou(s) {
    if (myToken == null) { you.classList.remove('show'); return; }
    you.classList.add('show');
    youToken.textContent = myToken;

    // Currently being served?
    if (s.nowServing && s.nowServing.token === myToken) {
      youAhead.textContent = '0';
      youWait.textContent = 'now';
      youStatus.innerHTML = '<span class="called-now">It\'s your turn — please go in. 🎉</span>';
      return;
    }

    const me = s.waiting.find((p) => p.token === myToken);
    if (me) {
      youAhead.textContent = me.aheadCount;
      youWait.textContent = me.estWaitMin <= 0 ? "you're next" : '~' + me.estWaitMin + ' min';
      youStatus.textContent = me.aheadCount === 0
        ? 'You are next in line.'
        : 'Position ' + me.position + ' in the queue.';
    } else {
      // Not waiting and not serving: either already seen, or unknown token.
      if (myToken <= s.lastToken) {
        youAhead.textContent = '—';
        youWait.textContent = 'done';
        youStatus.textContent = 'This token has already been seen or removed.';
      } else {
        youAhead.textContent = '—';
        youWait.textContent = '—';
        youStatus.textContent = 'Token not issued yet. Check the number with reception.';
      }
    }
  }

  lookupForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = Number(tokInput.value);
    if (!Number.isInteger(v) || v <= 0) { youStatus.textContent = 'Enter a valid token number.'; return; }
    myToken = v;
    if (latest) renderYou(latest);
  });

  tokInput.focus();
})();
