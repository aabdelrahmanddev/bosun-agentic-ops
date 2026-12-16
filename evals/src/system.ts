import { setTimeout as sleepFor } from 'node:timers/promises';
import type { Clock, Sleep } from '@bosun/core';

/** The real clock and timer behind core's ports, for the CLI and the Bedrock adapter. */

export const systemClock: Clock = { now: () => new Date() };

export const realSleep: Sleep = async (milliseconds, signal) => {
  await sleepFor(milliseconds, undefined, signal === undefined ? undefined : { signal });
};
