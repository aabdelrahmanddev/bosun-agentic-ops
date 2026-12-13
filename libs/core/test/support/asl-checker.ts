/**
 * A structural checker for Amazon States Language definitions. No validator is installed, and the compiler's
 * output is only as good as its routing, so this checks what a deployment would otherwise find late:
 * every transition resolves, every state can be reached, every state can reach an end, names are unique
 * across the whole definition, and each state type carries the fields it needs.
 *
 * It is not a full implementation of the specification. It is written for the subset the compiler emits and
 * refuses a state type outside that subset.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonRecord = { [key: string]: Json };

const MAX_NAME_LENGTH = 80;
const TERMINAL_TYPES = new Set(['Succeed', 'Fail']);
const KNOWN_TYPES = new Set(['Task', 'Choice', 'Pass', 'Map', 'Succeed', 'Fail']);

function isRecord(value: Json | undefined): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Every state a state can move to, with the field that names it. */
function transitions(state: JsonRecord): { field: string; target: Json | undefined }[] {
  const found: { field: string; target: Json | undefined }[] = [];
  if ('Next' in state) found.push({ field: 'Next', target: state.Next });
  if ('Default' in state) found.push({ field: 'Default', target: state.Default });
  for (const field of ['Choices', 'Catch'] as const) {
    const list = state[field];
    if (!Array.isArray(list)) continue;
    list.forEach((rule, index) => {
      found.push({ field: `${field}[${index}].Next`, target: isRecord(rule) ? rule.Next : undefined });
    });
  }
  return found;
}

function checkMachine(
  machine: Json | undefined,
  where: string,
  names: Set<string>,
  problems: string[],
): void {
  if (!isRecord(machine) || !isRecord(machine.States)) {
    problems.push(`${where}: not a state machine with "States"`);
    return;
  }
  const states = machine.States;
  const stateNames = Object.keys(states);
  if (typeof machine.StartAt !== 'string') {
    problems.push(`${where}: needs exactly one "StartAt"`);
    return;
  }
  if (!stateNames.includes(machine.StartAt)) {
    problems.push(`${where}: StartAt "${machine.StartAt}" is not a state`);
    return;
  }

  const edges = new Map<string, string[]>();
  const ends = new Set<string>();
  for (const name of stateNames) {
    const state = states[name];
    const at = `${where}/${name}`;
    if (names.has(name)) problems.push(`${at}: the state name is used twice in the definition`);
    names.add(name);
    if (name.length > MAX_NAME_LENGTH) problems.push(`${at}: the name is longer than ${MAX_NAME_LENGTH}`);
    if (!isRecord(state) || typeof state.Type !== 'string' || !KNOWN_TYPES.has(state.Type)) {
      problems.push(`${at}: unknown or missing Type`);
      continue;
    }

    const targets: string[] = [];
    for (const { field, target } of transitions(state)) {
      if (typeof target !== 'string' || !stateNames.includes(target)) {
        problems.push(`${at}: ${field} "${String(target)}" does not resolve in this scope`);
      } else {
        targets.push(target);
      }
    }
    edges.set(name, targets);

    const terminal = TERMINAL_TYPES.has(state.Type);
    if (terminal || state.End === true) ends.add(name);
    if (terminal && ('Next' in state || 'End' in state))
      problems.push(`${at}: a ${state.Type} has no Next or End`);
    if (state.Type === 'Choice') {
      if (!Array.isArray(state.Choices) || state.Choices.length === 0)
        problems.push(`${at}: a Choice needs Choices`);
      if (!('Default' in state)) problems.push(`${at}: a Choice without Default fails on an unmatched input`);
      if ('Next' in state || 'End' in state) problems.push(`${at}: a Choice has no Next or End`);
    } else if (!terminal && 'Next' in state === (state.End === true)) {
      problems.push(`${at}: needs exactly one of Next and End`);
    }
    if (state.Type === 'Task') {
      if (typeof state.Resource !== 'string') problems.push(`${at}: a Task needs a Resource`);
      if (typeof state.TimeoutSeconds !== 'number' || state.TimeoutSeconds <= 0) {
        problems.push(`${at}: a Task needs a positive TimeoutSeconds`);
      }
    }
    if (state.Type === 'Fail' && !('Error' in state) && !('ErrorPath' in state)) {
      problems.push(`${at}: a Fail needs Error or ErrorPath`);
    }
    for (const field of ['Retry', 'Catch'] as const) {
      const list = state[field];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        problems.push(`${at}: ${field} must be a list`);
        continue;
      }
      list.forEach((rule, index) => {
        const errors = isRecord(rule) ? rule.ErrorEquals : undefined;
        if (!Array.isArray(errors) || errors.length === 0)
          problems.push(`${at}: ${field}[${index}] needs ErrorEquals`);
        // "States.ALL" must stand alone and be the last rule, or the rules after it could never match.
        if (
          Array.isArray(errors) &&
          errors.includes('States.ALL') &&
          (errors.length > 1 || index !== list.length - 1)
        ) {
          problems.push(`${at}: ${field}[${index}] uses States.ALL other than alone and last`);
        }
      });
    }
    if (state.Type === 'Map') {
      if (typeof state.ItemsPath !== 'string') problems.push(`${at}: a Map needs ItemsPath`);
      checkMachine(state.ItemProcessor, `${at}/ItemProcessor`, names, problems);
    }
  }

  // Forward: every state can be reached from StartAt.
  const reached = new Set<string>([machine.StartAt]);
  const queue = [machine.StartAt];
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    for (const target of edges.get(name) ?? []) {
      if (!reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    }
  }
  for (const name of stateNames) {
    if (!reached.has(name)) problems.push(`${where}/${name}: cannot be reached from StartAt`);
  }

  // Backward: every state can reach an end, so no path is a trap.
  if (ends.size === 0) problems.push(`${where}: has no terminal state`);
  const canEnd = new Set<string>(ends);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, targets] of edges) {
      if (!canEnd.has(name) && targets.some((target) => canEnd.has(target))) {
        canEnd.add(name);
        grew = true;
      }
    }
  }
  for (const name of stateNames) {
    if (!canEnd.has(name)) problems.push(`${where}/${name}: cannot reach a terminal state`);
  }
}

/** The structural problems of a definition; empty when it is sound. */
export function checkAsl(definition: unknown): string[] {
  const problems: string[] = [];
  const parsed: Json = JSON.parse(JSON.stringify(definition));
  if (isRecord(parsed) && typeof parsed.TimeoutSeconds !== 'number')
    problems.push('$: needs a run-level TimeoutSeconds');
  checkMachine(parsed, '$', new Set<string>(), problems);
  return problems;
}

/** Every state of a definition by name, the states inside `Map` processors included. */
export function allStates(definition: unknown): Map<string, JsonRecord> {
  const found = new Map<string, JsonRecord>();
  const visit = (machine: Json | undefined): void => {
    if (!isRecord(machine) || !isRecord(machine.States)) return;
    for (const [name, state] of Object.entries(machine.States)) {
      if (!isRecord(state)) continue;
      found.set(name, state);
      if (state.Type === 'Map') visit(state.ItemProcessor);
    }
  };
  const parsed: Json = JSON.parse(JSON.stringify(definition));
  visit(parsed);
  return found;
}
