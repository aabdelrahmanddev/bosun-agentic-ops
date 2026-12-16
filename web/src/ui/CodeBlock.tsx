import './CodeBlock.css';

export interface CodeBlockProps {
  /** Names the block: "Policy text", "Workflow Spec (JSON)". */
  label: string;
  code: string;
}

/** Policy text and JSON, exactly as stored. Scrollable from the keyboard. */
export function CodeBlock({ label, code }: CodeBlockProps) {
  return (
    <figure className="code">
      <figcaption className="caption">{label}</figcaption>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must be reachable to be scrolled from the keyboard. */}
      <pre className="code__pre" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}
