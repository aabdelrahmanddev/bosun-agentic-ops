import type { Action, ToolDescriptor } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  actionHash,
  beginCall,
  buildAction,
  completeCall,
  DEFAULT_IN_FLIGHT_SECONDS,
  deriveIdempotencyKey,
  type LedgerKey,
  type LedgerStore,
  mayDispatch,
  type Random,
  type ReconcileFinding,
  resolveReconcile,
  type ToolResponseClass,
} from '../src/index.ts';
import { FakeClock, seededRandom } from './support/fakes.ts';
import { CONNECTION_ID, POST_FEES, RUN_ID, TENANT, tool } from './support/fixtures.ts';
import { MemoryLedgerStore } from './support/memory-ledger-store.ts';

/**
 * Property-style tests of the ledger protocol by simulation. There is no property-testing library in the
 * repository, so the generator is a seeded scheduler: a failing run prints its seed and can be repeated.
 *
 * One simulated world has one idempotency key, one target and any number of deliveries of the same call
 * (duplicates, retries, redrives). Each delivery runs the real `beginCall` / `completeCall` /
 * `resolveReconcile` as the interceptor and the executor would. The scheduler decides, at random:
 * - which delivery makes its next store operation (every interleaving of the conditional writes);
 * - that a delivery dies, between any two store operations or while its call is on the way;
 * - what happens to a call that was sent: it lands and answers, lands and the answer is lost, is rejected
 *   by the target before any effect, or never arrives;
 * - that a delivery stalls for any length of time while it holds a response or a reconcile finding;
 * - that time passes.
 *
 * The world keeps the one assumption the protocol states: a call lands, if it lands at all, within the
 * in-flight window of the invocation that sent it. Time cannot pass that point while a call is on the way.
 */

class Crash extends Error {}

type Mode = 'native' | 'lookup' | 'none';
const TOOLS: Record<Mode, ToolDescriptor> = {
  native: tool('tms___postCharge'),
  lookup: tool('tms___correctWeight'),
  none: tool('slack___postMessage'),
};
const INPUTS = {
  native: {
    reference: 'HF-SEA-10023',
    containerNo: 'MSKU1234565',
    chargeType: 'REWEIGH_FEE',
    amountMinor: 18000,
    currency: 'EUR',
  },
  lookup: { reference: 'HF-SEA-10023', containerNo: 'MSKU1234565', declaredKg: 20000, correctedKg: 21500 },
  none: { channel: 'ocean-import', text: 'Handled' },
} as const;

const IN_FLIGHT_MS = DEFAULT_IN_FLIGHT_SECONDS * 1000;

interface Waiter<Value> {
  resolve: (value: Value) => void;
  reject: (error: Error) => void;
}

interface Delivery {
  readonly worker: number;
  /** The call must land or be lost before this instant. */
  readonly deadline: number;
  readonly fate: 'lands' | 'lands_response_lost' | 'rejected' | 'never_arrives';
  waiter: Waiter<{ response: ToolResponseClass; resultRef?: string }> | undefined;
}

interface WorkerState {
  readonly id: number;
  readonly startedAt: number;
  /** `begin`: may still send. `transit`: its call is on the way. `after`: can no longer send. */
  phase: 'begin' | 'transit' | 'after';
  parked: Waiter<void> | undefined;
  done: boolean;
}

interface Outcome {
  /** How often the target carried out the effect. More than one is a duplicate side effect. */
  effects: number;
  /** Calls that reached the wire, in order. */
  dispatches: number;
  violations: string[];
  replays: string[];
  resultRef: string | undefined;
  finalState: string | undefined;
  counter: { count: number; sumMinor: number };
  log: string[];
}

async function simulate(mode: Mode, seed: number): Promise<Outcome> {
  const random: Random = seededRandom(seed);
  const pick = <Value>(values: readonly Value[]): Value => {
    const value = values[Math.floor(random() * values.length)];
    if (value === undefined) throw new Error('nothing to pick from');
    return value;
  };
  const clock = new FakeClock();
  const shared = new MemoryLedgerStore();
  const descriptor = TOOLS[mode];
  const idempotencyKey = deriveIdempotencyKey({
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    stepId: POST_FEES,
  });
  const action: Action = buildAction({
    tenantId: TENANT,
    environment: 'test',
    tool: descriptor,
    input: INPUTS[mode],
    idempotencyKey,
    connectionId: CONNECTION_ID,
  });
  const key: LedgerKey = { tenantId: TENANT, environment: 'test', idempotencyKey };
  const hash = actionHash(action);

  const outcome: Outcome = {
    effects: 0,
    dispatches: 0,
    violations: [],
    replays: [],
    resultRef: undefined,
    finalState: undefined,
    counter: { count: 0, sumMinor: 0 },
    log: [],
  };
  const workers: WorkerState[] = [];
  const inTransit: Delivery[] = [];
  /** True once any call for the key has landed: what a reconcile read finds. */
  let landed = false;
  /** Calls that were sent and that the protocol has not established as having had no effect. */
  let unsettled = 0;
  /** Set for the end of a run: nothing is lost, rejected or inconclusive any more. */
  let quiet = false;

  const pause = (worker: WorkerState): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      worker.parked = { resolve, reject };
    });

  /** The store as one delivery sees it: the scheduler decides when each operation happens. */
  const gated = (worker: WorkerState): LedgerStore => ({
    getEntry: async (entryKey) => {
      await pause(worker);
      return shared.getEntry(entryKey);
    },
    putEntryIfAbsent: async (entry) => {
      await pause(worker);
      return shared.putEntryIfAbsent(entry);
    },
    replaceEntryIf: async (next, expected) => {
      await pause(worker);
      const replaced = await shared.replaceEntryIf(next, expected);
      // Closing the entry as failed is the protocol's record that no earlier call had an effect.
      if (replaced && next.state === 'FAILED_DEFINITE') unsettled = 0;
      return replaced;
    },
    getCounter: async (ref) => {
      await pause(worker);
      return shared.getCounter(ref);
    },
    reserveCounter: async (reservation) => {
      await pause(worker);
      return shared.reserveCounter(reservation);
    },
    releaseCounter: async (release) => {
      await pause(worker);
      return shared.releaseCounter(release);
    },
  });

  const send = (worker: WorkerState): Promise<{ response: ToolResponseClass; resultRef?: string }> => {
    outcome.dispatches += 1;
    // The oracle. A target that does not deduplicate must never be sent a call while an earlier one for the
    // same key has landed or is on the way (the truth), nor while the protocol itself has not established
    // that every earlier one had no effect (no resend on a guess, even a lucky one).
    if (mode !== 'native' && (landed || inTransit.length > 0 || unsettled > 0)) {
      outcome.violations.push(
        `worker ${worker.id} sent a write while an earlier one was ${landed ? 'applied' : inTransit.length > 0 ? 'in flight' : 'of unknown outcome'}`,
      );
    }
    unsettled += 1;
    worker.phase = 'transit';
    return new Promise((resolve, reject) => {
      inTransit.push({
        worker: worker.id,
        deadline: worker.startedAt + IN_FLIGHT_MS - 1,
        fate: quiet
          ? 'lands'
          : pick(['lands', 'lands', 'lands_response_lost', 'rejected', 'never_arrives'] as const),
        waiter: { resolve, reject },
      });
    });
  };

  const land = (delivery: Delivery): void => {
    inTransit.splice(inTransit.indexOf(delivery), 1);
    let answer: { response: ToolResponseClass; resultRef?: string };
    // A target that deduplicates answers a repeated key with the first result; it does not reject it.
    const fate = mode === 'native' && landed && delivery.fate === 'rejected' ? 'lands' : delivery.fate;
    if (fate === 'lands' || fate === 'lands_response_lost') {
      // A target that deduplicates on the key carries the effect out once and answers the same again.
      if (!(mode === 'native' && landed)) outcome.effects += 1;
      landed = true;
      outcome.resultRef ??= `results/effect-of-worker-${delivery.worker}.json`;
      answer =
        fate === 'lands' ? { response: 'success', resultRef: outcome.resultRef } : { response: 'unknown' };
    } else {
      answer = { response: fate === 'rejected' ? 'definite_failure' : 'unknown' };
    }
    outcome.log.push(`land worker=${delivery.worker} fate=${fate}`);
    delivery.waiter?.resolve(answer);
  };

  const run = async (worker: WorkerState): Promise<void> => {
    const store = gated(worker);
    try {
      const decision = await beginCall(store, clock, {
        action,
        tool: descriptor,
        runId: RUN_ID,
        stepId: POST_FEES,
        lane: 'step',
      });
      outcome.log.push(
        `begin worker=${worker.id} ${decision.kind}${'method' in decision ? `:${decision.method}` : ''}${decision.kind === 'reject' ? `:${decision.reason}` : ''}`,
      );
      if (mayDispatch(decision) && decision.kind !== 'reject' && decision.kind !== 'replay') {
        // The delivery can die here: after it reserved the key and before it sent anything.
        await pause(worker);
        const answer = await send(worker);
        worker.phase = 'after';
        // The delivery may stall for any time with the response in hand.
        await pause(worker);
        const result = await completeCall(store, clock, {
          key,
          actionHash: hash,
          attempt: decision.entry.attempts,
          tool: descriptor,
          response: answer.response,
          ...(answer.resultRef === undefined ? {} : { resultRef: answer.resultRef }),
          ...(mode === 'native' ? { amountMinor: INPUTS.native.amountMinor } : {}),
        });
        outcome.log.push(`complete worker=${worker.id} ${answer.response} -> ${result.outcome}`);
        return;
      }
      worker.phase = 'after';
      if (decision.kind === 'replay') {
        outcome.replays.push(decision.resultRef);
      } else if (decision.kind === 'reconcile' && decision.method === 'lookup') {
        await pause(worker);
        const reading = quiet ? 1 : random();
        const finding: ReconcileFinding =
          reading < 0.15
            ? { kind: 'inconclusive' }
            : landed
              ? { kind: 'applied', resultRef: outcome.resultRef ?? 'results/found.json' }
              : { kind: 'not_applied' };
        // The delivery may stall for any time with the finding in hand, so the finding can be stale.
        await pause(worker);
        const result = await resolveReconcile(store, clock, {
          key,
          actionHash: hash,
          attempt: decision.entry.attempts,
          tool: descriptor,
          finding,
        });
        outcome.log.push(`reconcile worker=${worker.id} ${finding.kind} -> ${result.outcome}`);
      }
    } catch (thrown) {
      if (!(thrown instanceof Crash)) outcome.violations.push(`worker ${worker.id} threw ${String(thrown)}`);
      else outcome.log.push(`crash worker=${worker.id}`);
    } finally {
      worker.done = true;
      worker.phase = 'after';
    }
  };

  const spawn = (): void => {
    const worker: WorkerState = {
      id: workers.length,
      startedAt: clock.now().getTime(),
      phase: 'begin',
      parked: undefined,
      done: false,
    };
    workers.push(worker);
    void run(worker);
  };
  /** Lets every delivery run until it waits for the scheduler: parked, or waiting for its call to land. */
  const settle = async (): Promise<void> => {
    const waiting = (worker: WorkerState): boolean =>
      worker.done ||
      worker.parked !== undefined ||
      inTransit.some((delivery) => delivery.worker === worker.id && delivery.waiter !== undefined);
    for (let turn = 0; turn < 10_000; turn += 1) {
      if (workers.every(waiting)) return;
      await Promise.resolve();
    }
    outcome.violations.push('a delivery neither finished nor waited');
  };
  const resume = (worker: WorkerState): void => {
    const parked = worker.parked;
    worker.parked = undefined;
    parked?.resolve();
  };
  /** How far time may pass without breaking the in-flight assumption. */
  const timeAllowance = (): number => {
    const now = clock.now().getTime();
    const bounds = [
      ...inTransit.map((delivery) => delivery.deadline - now),
      ...workers
        .filter((worker) => !worker.done && worker.phase === 'begin')
        .map((worker) => worker.startedAt + IN_FLIGHT_MS - 1 - now),
    ];
    return bounds.length === 0 ? 4 * IN_FLIGHT_MS : Math.max(0, Math.min(...bounds));
  };

  const maxWorkers = 3 + Math.floor(random() * 6);
  let crashes = 0;
  spawn();
  for (let step = 0; step < 2000; step += 1) {
    await settle();
    const parked = workers.filter((worker) => worker.parked !== undefined);
    type Move = () => void;
    const moves: Move[] = [];
    for (const worker of parked) {
      // Weighted towards progress, so runs end.
      moves.push(
        () => resume(worker),
        () => resume(worker),
        () => resume(worker),
      );
      if (crashes < 4) {
        moves.push(() => {
          crashes += 1;
          const waiter = worker.parked;
          worker.parked = undefined;
          waiter?.reject(new Crash());
        });
      }
    }
    for (const delivery of inTransit) {
      moves.push(
        () => land(delivery),
        () => land(delivery),
      );
      if (delivery.waiter !== undefined && crashes < 4) {
        // The delivery dies while its call is on the way. The call still lands, or not, without it.
        moves.push(() => {
          crashes += 1;
          const waiter = delivery.waiter;
          delivery.waiter = undefined;
          waiter?.reject(new Crash());
        });
      }
    }
    const allowance = timeAllowance();
    if (allowance > 0) moves.push(() => clock.advanceMillis(Math.ceil(random() * allowance)));
    if (workers.length < maxWorkers) moves.push(spawn);
    if (parked.length === 0 && inTransit.length === 0 && workers.length >= maxWorkers) break;
    pick(moves)();
  }

  // Quiet end: no faults any more. Further deliveries arrive one at a time, each after the window. Whatever
  // the storm left behind must settle without a second effect.
  quiet = true;
  for (let round = 0; round < 6; round += 1) {
    clock.advanceMillis(IN_FLIGHT_MS + 1);
    const worker: WorkerState = {
      id: workers.length,
      startedAt: clock.now().getTime(),
      phase: 'begin',
      parked: undefined,
      done: false,
    };
    workers.push(worker);
    void run(worker);
    for (let step = 0; step < 200 && !worker.done; step += 1) {
      await settle();
      if (worker.parked !== undefined) resume(worker);
      for (const delivery of [...inTransit]) land(delivery);
    }
    if (!worker.done) outcome.violations.push('a quiet delivery did not finish');
  }

  const entry = shared.allEntries()[0];
  outcome.finalState = entry?.state;
  const counter = await shared.getCounter({
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    tool: descriptor.mcpName,
  });
  outcome.counter = { count: counter?.count ?? 0, sumMinor: counter?.sumMinor ?? 0 };
  if (entry?.state === 'COMMITTED' && entry.resultRef !== outcome.resultRef) {
    outcome.violations.push(
      `committed with ${entry.resultRef}, but the effect produced ${outcome.resultRef}`,
    );
  }
  return outcome;
}

const SEEDS = Array.from({ length: 500 }, (_unused, index) => index + 1);

describe.each(['native', 'lookup', 'none'] as const)('ledger protocol under faults: %s target', (mode) => {
  it('yields at most one side effect per key and never resends an open write on a guess', async () => {
    const summary = {
      committed: 0,
      failed: 0,
      unknown: 0,
      reserved: 0,
      withEffect: 0,
      replays: 0,
      dispatches: 0,
    };
    for (const seed of SEEDS) {
      const outcome = await simulate(mode, seed);
      const context = `mode=${mode} seed=${seed}\n${outcome.log.join('\n')}\n${outcome.violations.join('\n')}`;
      expect(outcome.violations, context).toEqual([]);
      expect(outcome.effects, context).toBeLessThanOrEqual(1);

      // A replay always answers with the result of the one effect.
      for (const replay of outcome.replays) expect(replay, context).toBe(outcome.resultRef);
      // The ledger never claims an effect that did not happen, and never forgets one it can establish.
      if (outcome.finalState === 'COMMITTED') expect(outcome.effects, context).toBe(1);
      if (outcome.finalState === 'FAILED_DEFINITE') expect(outcome.effects, context).toBe(0);
      if (mode !== 'none' && outcome.effects === 1) expect(outcome.finalState, context).toBe('COMMITTED');
      // A target without a key or a read is never guessed at: the entry stays open for a person.
      if (mode === 'none' && outcome.effects === 1)
        expect(['COMMITTED', 'UNKNOWN'], context).toContain(outcome.finalState);
      // The durable counter holds one share for a write that happened, and never more than one per key.
      // (A share can outlive a failed entry when its release was lost to a crash: that errs on the safe side.)
      if (outcome.effects === 1) expect(outcome.counter.count, context).toBe(1);
      expect(outcome.counter.count, context).toBeLessThanOrEqual(1);
      if (mode === 'native' && outcome.counter.count === 1)
        expect(outcome.counter.sumMinor, context).toBe(18000);

      summary.dispatches += outcome.dispatches;
      summary.replays += outcome.replays.length;
      summary.withEffect += outcome.effects;
      if (outcome.finalState === 'COMMITTED') summary.committed += 1;
      if (outcome.finalState === 'FAILED_DEFINITE') summary.failed += 1;
      if (outcome.finalState === 'UNKNOWN') summary.unknown += 1;
      if (outcome.finalState === 'RESERVED') summary.reserved += 1;
    }
    // The simulation must actually exercise the paths it claims to: effects, replays, failures, retries.
    expect(summary.withEffect).toBeGreaterThan(SEEDS.length / 4);
    expect(summary.replays).toBeGreaterThan(SEEDS.length / 4);
    // A target without a key is sent a call again only after a definite rejection, so it sees fewer calls.
    expect(summary.dispatches).toBeGreaterThan(mode === 'none' ? SEEDS.length / 2 : SEEDS.length);
    expect(summary.committed).toBeGreaterThan(mode === 'none' ? SEEDS.length / 10 : SEEDS.length / 4);
    if (mode === 'none') expect(summary.unknown).toBeGreaterThan(10);
    else expect(summary.unknown + summary.reserved).toBe(0);
  }, 60_000);
});
