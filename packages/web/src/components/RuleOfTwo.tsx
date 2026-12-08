/**
 * Capability profile of an agent after the "Agents Rule of Two": [A] untrusted input, [B] private data,
 * [C] state change or external communication. All three are acceptable only when every [C] action waits for a person.
 */
export function RuleOfTwo({ profile, compact = false }: { profile?: any; compact?: boolean }) {
  if (!profile) return <div className="small muted">No profile (definition not valid yet).</div>;
  const leg = (on: boolean, label: string, why: string[]) => (
    <div className={`r2-leg ${on ? 'on' : ''}`}>
      <strong>{label}</strong>
      {!compact && <div className="small">{on ? why.join('; ') || 'yes' : 'no'}</div>}
    </div>
  );
  return (
    <div className="stack">
      <div className="r2">
        {leg(true, 'A · untrusted input', ['run input, tool results and retrieved text can carry instructions'])}
        {leg(profile.privateData, 'B · private data', profile.reasons.privateData)}
        {leg(profile.stateChange, 'C · changes state or sends', profile.reasons.stateChange)}
      </div>
      <div className={`alert ${profile.ruleOfTwo ? 'ok' : 'warn'}`}>{profile.summary}</div>
      {!compact && (profile.gated.length > 0 || profile.blocked.length > 0) && (
        <div className="small">
          {profile.gated.length > 0 && (
            <div>
              Waits for a person: {profile.gated.map((g: string) => <code key={g}>{g} </code>)}
            </div>
          )}
          {profile.blocked.length > 0 && (
            <div className="muted">
              Granted but refused by policy (remove or add a rule): {profile.blocked.map((g: string) => <code key={g}>{g} </code>)}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function RuleOfTwoBadge({ profile }: { profile?: any }) {
  if (!profile) return <span className="badge">n/a</span>;
  const legs = ['A', profile.privateData && 'B', profile.stateChange && 'C'].filter(Boolean).join('+');
  return <span className={`badge ${profile.ruleOfTwo ? 'ok' : 'warn'}`} title={profile.summary}>{legs}{profile.privateData && profile.stateChange ? (profile.ruleOfTwo ? ' gated' : ' ungated') : ''}</span>;
}
