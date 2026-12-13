import {
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
  useId,
} from 'react';
import './Field.css';

interface FieldChrome {
  label: string;
  /** What to enter, shown under the label. */
  hint?: string | undefined;
  /** Why the value was refused. Announced, and tied to the control. */
  error?: string | undefined;
}

function Chrome({ id, label, hint, error, children }: FieldChrome & { id: string; children: ReactNode }) {
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      {hint === undefined ? null : (
        <p className="field__hint" id={`${id}-hint`}>
          {hint}
        </p>
      )}
      {children}
      {error === undefined ? null : (
        <p className="field__error" id={`${id}-error`} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

function describedBy(id: string, hint: string | undefined, error: string | undefined): string | undefined {
  const ids = [
    hint === undefined ? undefined : `${id}-hint`,
    error === undefined ? undefined : `${id}-error`,
  ];
  const present = ids.filter((value) => value !== undefined);
  return present.length === 0 ? undefined : present.join(' ');
}

export type FieldProps = FieldChrome & Omit<InputHTMLAttributes<HTMLInputElement>, 'id'>;

export function Field({ label, hint, error, ...input }: FieldProps) {
  const id = useId();
  return (
    <Chrome id={id} label={label} hint={hint} error={error}>
      <input
        {...input}
        id={id}
        className="field__control"
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy(id, hint, error)}
      />
    </Chrome>
  );
}

export type TextAreaProps = FieldChrome &
  Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'id' | 'className'> & {
    /** The value is JSON or policy text: set in the monospace face. */
    code?: boolean;
  };

export function TextArea({ label, hint, error, code = false, ...input }: TextAreaProps) {
  const id = useId();
  return (
    <Chrome id={id} label={label} hint={hint} error={error}>
      <textarea
        {...input}
        id={id}
        className={`field__control field__control--area${code ? ' field__control--code' : ''}`}
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy(id, hint, error)}
      />
    </Chrome>
  );
}

export type SelectProps = FieldChrome &
  Omit<SelectHTMLAttributes<HTMLSelectElement>, 'id'> & { children: ReactNode };

export function Select({ label, hint, error, children, ...input }: SelectProps) {
  const id = useId();
  return (
    <Chrome id={id} label={label} hint={hint} error={error}>
      <select
        {...input}
        id={id}
        className="field__control"
        aria-invalid={error === undefined ? undefined : true}
        aria-describedby={describedBy(id, hint, error)}
      >
        {children}
      </select>
    </Chrome>
  );
}

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'type'> {
  label: string;
  /** A second line under the label. */
  detail?: string | undefined;
}

export function Checkbox({ label, detail, ...input }: CheckboxProps) {
  const id = useId();
  return (
    <div className="check">
      <input {...input} id={id} type="checkbox" className="check__box" />
      <label htmlFor={id} className="check__label">
        {label}
        {detail === undefined ? null : <span className="check__detail">{detail}</span>}
      </label>
    </div>
  );
}
