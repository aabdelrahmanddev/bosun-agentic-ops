import { Handle, Position, type NodeProps } from '@xyflow/react';
import { createContext, useContext } from 'react';
import { CATEGORY_COLORS, portsOf, summary, type RFNode } from './model';

export const LookupContext = createContext<{ agents: Record<string, string>; workflows: Record<string, string> }>({ agents: {}, workflows: {} });

export function WfNodeView({ data, selected }: NodeProps<RFNode>) {
  const lookups = useContext(LookupContext);
  const { node, spec, status, issues } = data;
  const ports = portsOf(node, spec);
  const cat = spec?.category ?? 'logic';
  const hasError = issues?.some((i) => i.severity === 'error');
  return (
    <div className={`wf-node ${selected ? 'selected' : ''} ${status ? `st-${status}` : ''} ${hasError ? 'has-error' : ''}`} title={issues?.map((i) => i.message).join('\n')}>
      {!spec?.isTrigger && <Handle type="target" position={Position.Left} style={{ background: '#8a97a6' }} />}
      <div className={`head cat-${cat}`}>
        <span className="dot" style={{ background: CATEGORY_COLORS[cat] }} />
        <span className="title">{node.name}</span>
      </div>
      <div className="body">
        <div className="small">
          {spec?.label ?? node.type}
          {status && <span style={{ float: 'right' }}>{status}</span>}
        </div>
        {summary(node, lookups) && <div className="small mono" style={{ color: '#3b4656', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{summary(node, lookups)}</div>}
      </div>
      {ports.length > 0 && (
        <div className="ports">
          {ports.map((p) => (
            <div key={p} style={{ position: 'relative', paddingRight: 6 }}>
              {p}
              <Handle id={p} type="source" position={Position.Right} style={{ top: '50%', right: -9, background: p === 'error' ? '#b3261e' : CATEGORY_COLORS[cat] }} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
