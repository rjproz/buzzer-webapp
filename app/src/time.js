/**
 * Clock synchronisation and buzz-time correction.
 *
 * The server initiates an NTP-style exchange over the WebSocket:
 *
 *   server -> client : t1
 *   client -> server : t2 (receive), t3 (send)
 *   server           : t4 (receive)
 *
 * With those four timestamps (t1/t4 on the server clock, t2/t3 on the
 * client clock) we can estimate both the round-trip time and the offset
 * between the two clocks without ever comparing wall-clock strings.
 */

export const MAX_CLOCK_SAMPLES = 9;

/**
 * @param {{t1:number,t2:number,t3:number,t4:number}} timestamps
 * @returns {{rtt:number, offset:number}|null}
 */
export function clockSample({ t1, t2, t3, t4 }) {
  if (![t1, t2, t3, t4].every((value) => Number.isFinite(value))) return null;

  const rtt = (t4 - t1) - (t3 - t2);
  if (rtt < 0 || rtt > 10_000) return null;

  // serverClock - clientClock
  const offset = ((t1 - t2) + (t4 - t3)) / 2;
  if (!Number.isFinite(offset)) return null;

  return { rtt, offset };
}

/**
 * Keep the most recent samples. The offset is later chosen from the
 * lowest-RTT samples, which are the least affected by queuing jitter.
 *
 * @param {Array<{rtt:number, offset:number}>} samples
 * @param {{rtt:number, offset:number}|null} sample
 */
export function addClockSample(samples, sample) {
  if (!sample) return samples;
  const next = samples.concat(sample);
  return next.length > MAX_CLOCK_SAMPLES ? next.slice(-MAX_CLOCK_SAMPLES) : next;
}

/**
 * Pick a robust offset from the best (lowest RTT) samples.
 *
 * @param {Array<{rtt:number, offset:number}>} samples
 * @returns {{offset:number, rtt:number}|null}
 */
export function bestClock(samples) {
  if (!samples || samples.length === 0) return null;
  const lowest = [...samples].sort((a, b) => a.rtt - b.rtt);
  const best = lowest.slice(0, Math.min(3, lowest.length));
  const offsets = best.map((sample) => sample.offset).sort((a, b) => a - b);
  const offset = offsets[Math.floor(offsets.length / 2)];
  return { offset, rtt: lowest[0].rtt };
}

/**
 * Turn a client click timestamp into a server-clock instant.
 *
 * This app deliberately trusts the device's own click instant. Network
 * arrival time is NOT used for ranking: a player who clicked first must win
 * even if their packet arrives after another player's. The clock offset only
 * puts different device clocks onto the same timeline; it does not reorder
 * based on latency.
 *
 * @param {{clickAt:number, offset:number|null|undefined}} input
 * @returns {{clickServer:number}|null}
 */
export function correctedClick({ clickAt, offset }) {
  if (!Number.isFinite(clickAt) || !Number.isFinite(offset)) return null;

  const clickServer = clickAt + offset;
  if (!Number.isFinite(clickServer)) return null;

  return { clickServer };
}
