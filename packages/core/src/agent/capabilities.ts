import type { ActionRisk, EgressChannel } from '../tools/types';

/**
 * Capability profile of one agent definition, after Meta's "Agents Rule of Two" (October 2025): within one session
 * an agent should have at most two of
 *   [A] processes untrustworthy input,
 *   [B] has access to sensitive systems or private data,
 *   [C] can change state or communicate externally,
 * and an agent that needs all three should not run autonomously: a human approves the [C] actions.
 *
 * The platform computes this when an agent is published (ADR-0037). It is a design-time review of what the
 * definition *can* do; the per-call controls (policy decision, approvals, egress rules) still apply at run time.
 */

export interface CapabilityTool {
  ref: string;
  risk: ActionRisk;
  /** decision for this agent with no input: 'allow' means it can run without a person; 'require_approval' gates it */
  gate: 'allow' | 'require_approval' | 'deny';
  egress?: EgressChannel;
}

export interface CapabilityInput {
  knowledge: boolean;
  tools: CapabilityTool[];
  workflowTools: Array<{ id: string; name: string }>;
  subAgents: Array<{ id: string; name: string; profile: CapabilityProfile | null }>;
}

export interface CapabilityProfile {
  /** [A] always true: an agent reads run input, tool output and retrieved text, any of which can carry instructions */
  untrustedInput: boolean;
  privateData: boolean;
  stateChange: boolean;
  /** state-changing or outbound actions that can run without a person approving each call */
  ungated: string[];
  /** actions a person approves per call (they make the profile acceptable even with all three properties) */
  gated: string[];
  /** granted in the definition but refused by policy for this agent: dead grants to remove */
  blocked: string[];
  reasons: { privateData: string[]; stateChange: string[] };
  /** true when at most two of A, B, C hold, or when every [C] action is gated by an approval */
  ruleOfTwo: boolean;
  summary: string;
}

export function assessCapabilities(x: CapabilityInput): CapabilityProfile {
  const privateReasons: string[] = [];
  const changeReasons: string[] = [];
  const ungated: string[] = [];
  const gated: string[] = [];
  const blocked: string[] = [];

  if (x.knowledge) privateReasons.push('retrieves tenant knowledge');
  for (const t of x.tools) {
    if (t.gate === 'deny') {
      blocked.push(t.ref); // a tool the policy never permits for this agent adds no capability
      continue;
    }
    if (t.risk === 'read') privateReasons.push(`reads ${t.ref}`);
    else {
      changeReasons.push(`${t.egress ? 'sends via' : t.risk === 'destructive' ? 'destructive' : 'writes'} ${t.ref}`);
      (t.gate === 'require_approval' ? gated : ungated).push(t.ref);
    }
  }
  for (const w of x.workflowTools) {
    // A callable workflow runs its own nodes under its own policy; from the agent's side it is an ungated action.
    changeReasons.push(`starts workflow "${w.name}"`);
    ungated.push(`workflow:${w.name}`);
  }
  for (const s of x.subAgents) {
    const p = s.profile;
    if (!p || p.privateData) privateReasons.push(`delegates to "${s.name}"${p ? ' (reads private data)' : ' (profile unknown)'}`);
    if (!p || p.stateChange) {
      changeReasons.push(`delegates to "${s.name}"${p ? ' (changes state)' : ' (profile unknown)'}`);
      if (!p) ungated.push(`agent:${s.name}`);
      else {
        ungated.push(...p.ungated.map((u) => `agent:${s.name} → ${u}`));
        gated.push(...p.gated.map((g) => `agent:${s.name} → ${g}`));
      }
    }
  }

  const privateData = privateReasons.length > 0;
  const stateChange = changeReasons.length > 0;
  const all3 = privateData && stateChange;
  const ruleOfTwo = !all3 || ungated.length === 0;
  const summary = !all3
    ? `Holds ${privateData ? 'A+B' : stateChange ? 'A+C' : 'A only'}: within the Rule of Two.`
    : ungated.length === 0
      ? 'Holds A+B+C, but every state change or outbound action waits for a person: acceptable.'
      : `Holds A+B+C with ${ungated.length} action(s) that run without a person: ${ungated.join(', ')}.`;
  return {
    untrustedInput: true,
    privateData,
    stateChange,
    ungated,
    gated,
    blocked,
    reasons: { privateData: privateReasons, stateChange: changeReasons },
    ruleOfTwo,
    summary,
  };
}
