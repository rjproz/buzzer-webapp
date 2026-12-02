import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AppError,
  HOST_GRACE_MS,
  PLAYER_GRACE_MS,
  RoomStore,
  isValidCode,
  normalizeCode
} from '../src/rooms.js';
import {
  addClockSample,
  bestClock,
  clockSample,
  correctedClick
} from '../src/time.js';

test('room codes are exactly six digits', () => {
  assert.equal(normalizeCode('12a34 56'), '123456');
  assert.equal(normalizeCode('12345'), '12345');
  assert.equal(normalizeCode(' 000123 '), '000123');
  assert.equal(isValidCode('123456'), true);
  assert.equal(isValidCode('000000'), true);
  assert.equal(isValidCode('12345'), false);
  assert.equal(isValidCode('abcdef'), false);
});

test('host chooses the room code and is identified by cookie', () => {
  const store = new RoomStore();
  const first = store.hosted('123456', 'host-cookie-a', 1_000);
  assert.equal(first.created, true);
  assert.equal(first.room.code, '123456');
  assert.equal(first.room.hostConnected, true);

  const resumed = store.hosted('123456', 'host-cookie-a', 2_000);
  assert.equal(resumed.created, false);
  assert.equal(resumed.room, first.room);

  assert.throws(
    () => store.hosted('123456', 'host-cookie-b', 3_000),
    (error) => error instanceof AppError && error.code === 'code-taken'
  );
  assert.throws(
    () => store.hosted('12345', 'host-cookie-a', 3_000),
    (error) => error instanceof AppError && error.code === 'invalid-code'
  );
});

test('one player seat per cookie; a name change renames that seat', () => {
  const store = new RoomStore();
  const { room } = store.hosted('222222', 'host-cookie', 1_000);

  const first = room.join('Alex', 'player-cookie', 1_100);
  assert.equal(first.resumed, false);
  assert.equal(first.player.name, 'Alex');

  const rejoin = room.join('Alex', 'player-cookie', 1_200);
  assert.equal(rejoin.resumed, true);
  assert.equal(rejoin.player.id, first.player.id);
  assert.equal(room.players.size, 1);

  // Same browser, new name -> the existing seat is renamed, not duplicated.
  const renamed = room.join('Alexander', 'player-cookie', 1_300);
  assert.equal(renamed.resumed, true);
  assert.equal(renamed.player.id, first.player.id);
  assert.equal(renamed.player.name, 'Alexander');
  assert.equal(room.players.size, 1);

  const renamedBack = room.join('Alex', 'player-cookie', 1_400);
  assert.equal(renamedBack.player.id, first.player.id);
  assert.equal(renamedBack.player.name, 'Alex');
  assert.equal(room.players.size, 1);

  room.markPlayerDisconnected(first.player.id, 1_500);
  assert.equal(room.snapshot(1_500).players[0].connected, false);
  const resumed = room.resumePlayer('player-cookie', 1_600);
  assert.equal(resumed.id, first.player.id);
  assert.equal(room.snapshot(1_600).players[0].connected, true);

  // A different cookie cannot claim this seat.
  assert.equal(room.resumePlayer('wrong-cookie', 1_700), null);

  // The same cookie gets a separate seat in a different room.
  const other = store.hosted('888888', 'other-host-cookie', 1_700).room;
  const otherSeat = other.join('Alex', 'player-cookie', 1_800);
  assert.notEqual(otherSeat.player.id, first.player.id);
  assert.equal(other.players.size, 1);
  assert.equal(room.players.size, 1);
});

test('different cookies get different player seats and duplicate names are unique', () => {
  const store = new RoomStore();
  const { room } = store.hosted('333333', 'host-cookie', 1_000);

  const a = room.join('Sam', 'cookie-a', 1_100);
  const b = room.join('Sam', 'cookie-b', 1_100);
  assert.notEqual(a.player.id, b.player.id);
  assert.equal(a.player.name, 'Sam');
  assert.equal(b.player.name, 'Sam (2)');
});

test('players and host presence are included in snapshots', () => {
  const store = new RoomStore();
  const { room } = store.hosted('444444', 'host-cookie', 1_000);
  const { player } = room.join('Presence', 'player-cookie', 1_100);

  let snapshot = room.snapshot(1_200);
  assert.equal(snapshot.hostConnected, true);
  assert.equal(snapshot.players[0].connected, true);

  room.markPlayerDisconnected(player.id, 1_300);
  snapshot = room.snapshot(1_400);
  assert.equal(snapshot.players[0].connected, false);

  room.hostConnected = false;
  snapshot = room.snapshot(1_500);
  assert.equal(snapshot.hostConnected, false);
});

test('lock, unlock, round fencing and ranking', () => {
  const store = new RoomStore();
  const { room } = store.hosted('555555', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;
  const b = room.join('B', 'cookie-b', 1_100).player;

  assert.equal(room.locked, true);
  assert.equal(room.addBuzz(a, { clickAt: 1_200, offset: 0, now: 1_250 }).reason, 'locked');

  room.newRound(2_000);
  assert.equal(room.locked, true);
  assert.equal(room.roundId, 1);
  room.unlock(2_100);
  assert.equal(room.locked, false);

  const first = room.addBuzz(a, {
    clickAt: 2_050,
    offset: 0,
    roundId: 1,
    now: 2_100
  });
  const second = room.addBuzz(b, {
    clickAt: 2_080,
    offset: 0,
    roundId: 1,
    now: 2_100
  });

  assert.equal(first.ok, true);
  assert.equal(first.rank, 1);
  assert.equal(second.rank, 2);
  assert.equal(room.ranking()[0].name, 'A');
  assert.equal(room.ranking()[0].sinceFirstMs, 0);
  assert.equal(room.ranking()[1].sinceFirstMs, 30);

  const duplicate = room.addBuzz(a, {
    clickAt: 2_060,
    offset: 0,
    roundId: 1,
    now: 2_120
  });
  assert.equal(duplicate.reason, 'already-buzzed');

  room.newRound(3_000);
  assert.equal(room.locked, true);
  assert.equal(room.roundId, 2);
  room.unlock(3_100);

  const stale = room.addBuzz(a, {
    clickAt: 3_050,
    offset: 0,
    roundId: 1,
    now: 3_150
  });
  assert.equal(stale.reason, 'stale-round');

  room.lock(3_200);
  const locked = room.addBuzz(a, {
    clickAt: 3_250,
    offset: 0,
    roundId: 2,
    now: 3_300
  });
  assert.equal(locked.reason, 'locked');
});

test('new round clears and locks; unlock keeps the existing standings', () => {
  const store = new RoomStore();
  const { room } = store.hosted('565656', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;

  room.newRound(2_000);
  assert.equal(room.locked, true);
  assert.equal(room.roundId, 1);

  room.unlock(2_100);
  assert.equal(room.locked, false);

  room.addBuzz(a, {
    clickAt: 2_150,
    offset: 0,
    roundId: 1,
    now: 2_200
  });
  assert.equal(room.buzzes.length, 1);

  room.lock(2_300);
  assert.equal(room.locked, true);
  room.unlock(2_400);
  assert.equal(room.locked, false);
  assert.equal(room.buzzes.length, 1);
  assert.equal(room.roundId, 1);

  room.newRound(2_500);
  assert.equal(room.locked, true);
  assert.equal(room.buzzes.length, 0);
  assert.equal(room.roundId, 2);
});

test('an earlier local click wins even when its packet arrives later', () => {
  const store = new RoomStore();
  const { room } = store.hosted('666666', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;
  const b = room.join('B', 'cookie-b', 1_100).player;

  room.newRound(2_000);
  room.unlock(2_001);

  // B clicks later but its packet arrives first.
  const bBuzz = room.addBuzz(b, {
    clickAt: 2_110,
    offset: 0,
    roundId: 1,
    now: 2_120
  });
  assert.equal(bBuzz.ok, true);
  assert.equal(bBuzz.rank, 1);

  // A clicked earlier but the packet only reaches the server much later.
  const aBuzz = room.addBuzz(a, {
    clickAt: 2_050,
    offset: 0,
    roundId: 1,
    now: 7_500
  });
  assert.equal(aBuzz.ok, true);
  assert.equal(aBuzz.rank, 1);

  const ranking = room.ranking();
  assert.deepEqual(ranking.map((buzz) => buzz.name), ['A', 'B']);
  assert.equal(ranking[0].sinceFirstMs, 0);
  assert.equal(ranking[1].sinceFirstMs, 60);
});

test('clock offset puts device clocks on the same timeline', () => {
  const store = new RoomStore();
  const { room } = store.hosted('999999', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;
  const b = room.join('B', 'cookie-b', 1_100).player;

  room.newRound(2_000);
  room.unlock(2_001);

  // Client A's clock is 5000ms ahead; corrected time is 2050.
  room.addBuzz(a, {
    clickAt: 7_050,
    offset: -5_000,
    roundId: 1,
    now: 2_100
  });

  // Client B's clock is 1000ms behind; corrected time is 2100.
  room.addBuzz(b, {
    clickAt: 1_100,
    offset: 1_000,
    roundId: 1,
    now: 2_150
  });

  assert.deepEqual(room.ranking().map((buzz) => buzz.name), ['A', 'B']);
});

test('buzz without a clock sync is rejected instead of using arrival time', () => {
  const store = new RoomStore();
  const { room } = store.hosted('121212', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;
  room.newRound(2_000);
  room.unlock(2_001);

  const result = room.addBuzz(a, {
    clickAt: 2_050,
    offset: null,
    roundId: 1,
    now: 2_100
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'clock-syncing');
  assert.equal(room.buzzes.length, 0);
});

test('exact click-time ties are deterministic, not arrival ordered', () => {
  const store = new RoomStore();
  const { room } = store.hosted('131313', 'host-cookie', 1_000);
  const a = room.join('A', 'cookie-a', 1_100).player;
  const b = room.join('B', 'cookie-b', 1_100).player;
  room.newRound(2_000);
  room.unlock(2_001);

  // B arrives first, but both clicks are exactly equal.
  room.addBuzz(b, {
    clickAt: 2_100,
    offset: 0,
    roundId: 1,
    now: 2_110
  });
  room.addBuzz(a, {
    clickAt: 2_100,
    offset: 0,
    roundId: 1,
    now: 2_900
  });

  const expected = [a.id, b.id].sort((left, right) => left.localeCompare(right));
  assert.deepEqual(
    room.ranking().map((buzz) => buzz.playerId),
    expected
  );
});

test('renaming a player updates their existing buzz label', () => {
  const store = new RoomStore();
  const { room } = store.hosted('141414', 'host-cookie', 1_000);
  const a = room.join('Old', 'cookie-a', 1_100).player;

  room.newRound(2_000);
  room.unlock(2_001);
  room.addBuzz(a, {
    clickAt: 2_050,
    offset: 0,
    roundId: 1,
    now: 2_100
  });
  assert.equal(room.ranking()[0].name, 'Old');

  room.join('New', 'cookie-a', 2_200);
  assert.equal(room.ranking()[0].name, 'New');
  assert.equal(room.players.size, 1);
});

test('player seats expire after the player grace period', () => {
  const store = new RoomStore();
  const { room } = store.hosted('777777', 'host-cookie', 1_000);
  const { player } = room.join('A', 'cookie-a', 1_100);

  room.markPlayerDisconnected(player.id, 1_200);
  const pruned = store.sweep(1_200 + PLAYER_GRACE_MS + 1, {
    playerGraceMs: PLAYER_GRACE_MS
  });
  assert.equal(pruned.removed.length, 0);
  assert.equal(room.players.size, 0);
  assert.equal(room.buzzes.length, 0);
  assert.equal(store.size, 1);
});

test('room expires only after the host has been absent for 30 minutes', () => {
  const store = new RoomStore();
  const { room } = store.hosted('787878', 'host-cookie', 1_000);

  // Host is connected: no amount of player absence removes the room.
  assert.equal(store.sweep(1_000 + HOST_GRACE_MS + 1).removed.length, 0);
  assert.equal(store.size, 1);

  // Players may still be connected; host absence alone starts the countdown.
  const absentAt = 2_000_000;
  room.join('StillHere', 'player-cookie', absentAt);
  room.hostConnected = false;
  room.hostLastSeen = absentAt;

  assert.equal(store.sweep(absentAt + HOST_GRACE_MS - 1).removed.length, 0);
  assert.equal(store.size, 1);

  const removed = store.sweep(absentAt + HOST_GRACE_MS + 1);
  assert.equal(removed.removed.length, 1);
  assert.equal(store.size, 0);
});

test('host reconnection cancels and restarts the 30-minute timer', () => {
  const store = new RoomStore();
  const { room } = store.hosted('797979', 'host-cookie', 1_000);

  room.hostConnected = false;
  room.hostLastSeen = 1_000;

  // Host returns before expiry.
  room.hostConnected = true;
  room.hostLastSeen = 1_000 + HOST_GRACE_MS - 1;
  assert.equal(store.sweep(1_000 + HOST_GRACE_MS + 1).removed.length, 0);
  assert.equal(store.size, 1);

  // A later disconnect starts a fresh timer.
  const laterAbsentAt = 5_000_000;
  room.hostConnected = false;
  room.hostLastSeen = laterAbsentAt;
  assert.equal(store.sweep(laterAbsentAt + HOST_GRACE_MS - 1).removed.length, 0);
  assert.equal(store.sweep(laterAbsentAt + HOST_GRACE_MS + 1).removed.length, 1);
  assert.equal(store.size, 0);
});

test('clock samples estimate offset and RTT', () => {
  const sample = clockSample({ t1: 1_000, t2: 5_000, t3: 5_000, t4: 1_100 });
  assert.deepEqual(sample, { rtt: 100, offset: -3_950 });

  assert.equal(clockSample({ t1: 1_000, t2: 5_000, t3: 7_000, t4: 1_100 }), null);
});

test('best clock prefers the lowest-RTT samples', () => {
  const samples = [
    { rtt: 500, offset: 1_000 },
    { rtt: 20, offset: 100 },
    { rtt: 30, offset: 110 },
    { rtt: 30, offset: 105 }
  ];
  const best = bestClock(samples);
  assert.equal(best.rtt, 20);
  assert.equal(best.offset, 105);

  const extended = addClockSample([], { rtt: 10, offset: 1 });
  assert.equal(extended.length, 1);
});

test('corrected click time uses only the local instant and clock offset', () => {
  assert.deepEqual(correctedClick({ clickAt: 1_100, offset: 0 }), {
    clickServer: 1_100
  });
  assert.deepEqual(correctedClick({ clickAt: 1_100, offset: 250 }), {
    clickServer: 1_350
  });

  // A very old local click is still used as-is; arrival is irrelevant.
  assert.deepEqual(correctedClick({ clickAt: 1_000, offset: 0 }), {
    clickServer: 1_000
  });

  assert.equal(correctedClick({ clickAt: 1_000, offset: null }), null);
  assert.equal(correctedClick({ clickAt: Number.NaN, offset: 0 }), null);
});
