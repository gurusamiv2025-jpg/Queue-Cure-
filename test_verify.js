/* End-to-end verification: real server, real Socket.IO clients, no mocks.
   Each client keeps its own "latest snapshot" exactly like the browser would,
   updated only via state:update — so asserting on it proves live, no-refresh sync. */
const { server } = require('./server');
const { io: Client } = require('socket.io-client');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  -> ' + extra : '')); }
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const url = 'http://localhost:' + port;

  const desk = Client(url);   // receptionist screen
  const room = Client(url);   // waiting-room screen

  // Browser-like local mirrors, updated ONLY by server broadcasts.
  let deskState = null, roomState = null;
  desk.on('state:update', (s) => { deskState = s; });
  room.on('state:update', (s) => { roomState = s; });

  await Promise.all([
    new Promise((r) => desk.on('connect', r)),
    new Promise((r) => room.on('connect', r)),
  ]);
  await sleep(120); // allow initial snapshots to land

  console.log('\n[1] Initial snapshot pushed to both screens on connect');
  check('desk got initial state', deskState !== null);
  check('room got initial state', roomState !== null);
  check('both start empty', deskState.waitingCount === 0 && roomState.waitingCount === 0);

  console.log('\n[2] Add patients — BOTH screens update without refresh');
  desk.emit('patient:add', { name: 'Asha' });
  await sleep(100);
  check('desk reflects 1 waiting', deskState.waitingCount === 1);
  check('room reflects 1 waiting (live)', roomState.waitingCount === 1);
  check('token assigned = 1', deskState.waiting[0].token === 1);

  desk.emit('patient:add', { name: 'Bilal' });
  desk.emit('patient:add', { name: '' }); // walk-in, no name
  await sleep(120);
  check('3 patients waiting on room screen', roomState.waitingCount === 3);
  check('tokens are 1,2,3 in FIFO order', roomState.waiting.map(p => p.token).join() === '1,2,3');

  console.log('\n[3] Wait time computed, not hardcoded (default phase, 8 min)');
  check('avgSource = default', roomState.avgSource === 'default');
  check('default avg = 8 min', roomState.avgMin === 8);
  check('patient #1 est wait 0', roomState.waiting[0].estWaitMin === 0, roomState.waiting[0].estWaitMin);
  check('patient #2 est wait ~8', roomState.waiting[1].estWaitMin === 8, roomState.waiting[1].estWaitMin);
  check('patient #3 est wait ~16', roomState.waiting[2].estWaitMin === 16, roomState.waiting[2].estWaitMin);

  console.log('\n[4] Call Next syncs both screens + records REAL duration');
  desk.emit('queue:callNext');
  await sleep(100);
  check('desk now serving token 1', deskState.nowServing && deskState.nowServing.token === 1);
  check('room now serving token 1 (same instant)', roomState.nowServing && roomState.nowServing.token === 1);
  check('waiting dropped to 2 on room', roomState.waitingCount === 2);

  await sleep(1200); // a real ~1.2s consultation
  desk.emit('queue:callNext');
  await sleep(100);
  check('now serving token 2', deskState.nowServing.token === 2);
  check('seen count = 1', deskState.completedCount === 1);
  check('avgSource switched to observed', deskState.avgSource === 'observed', deskState.avgSource);
  check('observed avg from real ~1.2s consult (<1 min)', deskState.avgMin < 1, deskState.avgMin);

  console.log('\n[5] Set average consultation time (config event)');
  desk.emit('config:setAvgTime', { minutes: 5 });
  await sleep(100);
  check('defaultAvgMin updated to 5', deskState.defaultAvgMin === 5);
  check('avg still observed (real data wins)', deskState.avgSource === 'observed');

  console.log('\n[6] Edge cases — no-show remove & undo');
  desk.emit('patient:add', { name: 'NoShow' });
  await sleep(100);
  const noShowToken = deskState.waiting[deskState.waiting.length - 1].token;
  desk.emit('patient:remove', { token: noShowToken });
  await sleep(100);
  check('removed token gone from queue', !deskState.waiting.some(p => p.token === noShowToken));

  // Currently serving token 2; undo should restore token 1 and push 2 back to front.
  desk.emit('queue:undo');
  await sleep(100);
  check('undo restored previous serving (token 1)', deskState.nowServing && deskState.nowServing.token === 1, deskState.nowServing && deskState.nowServing.token);
  check('undone patient (token 2) back at queue front', deskState.waiting[0] && deskState.waiting[0].token === 2);

  console.log('\n[7] Edge case — drain to empty then call on empty queue');
  let guard = 0;
  while (deskState.waitingCount > 0 && guard++ < 25) {
    desk.emit('queue:callNext');
    await sleep(40);
  }
  desk.emit('queue:callNext'); // serving someone, none waiting -> empties
  await sleep(100);
  check('queue empties cleanly (nowServing null)', deskState.nowServing === null, JSON.stringify(deskState.nowServing));
  check('waitingCount 0', deskState.waitingCount === 0);
  desk.emit('queue:callNext'); // call on totally empty queue must be safe
  await sleep(100);
  check('calling next on empty queue is safe', deskState.nowServing === null && deskState.waitingCount === 0);

  console.log('\n[8] Concurrency — two simultaneous Call Next from two screens');
  desk.emit('patient:add', { name: 'C1' });
  desk.emit('patient:add', { name: 'C2' });
  desk.emit('patient:add', { name: 'C3' });
  await sleep(150);
  const startTokens = deskState.waiting.map(p => p.token); // [x, x+1, x+2]
  // Fire two calls in the same tick from two different sockets.
  desk.emit('queue:callNext');
  room.emit('queue:callNext');
  await sleep(200);
  check('exactly one patient still waiting after 2 concurrent calls', deskState.waitingCount === 1, deskState.waitingCount);
  check('serving = 2nd issued token (FIFO held)', deskState.nowServing.token === startTokens[1], deskState.nowServing.token + ' vs ' + startTokens[1]);
  check('remaining = 3rd issued token (no dup/skip)', deskState.waiting.length === 1 && deskState.waiting[0].token === startTokens[2]);

  console.log('\n==== ' + pass + ' passed, ' + fail + ' failed ====');
  desk.close(); room.close(); server.close();
  process.exit(fail === 0 ? 0 : 1);
})();
