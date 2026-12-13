import type { ButtonHTMLAttributes, ReactNode } from 'react';
import './Button.css';

export type ButtonVariant = 'primary' | 'quiet' | 'danger';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** `primary` is the one filled button of a screen. Everything else is `quiet`. */
  variant?: ButtonVariant;
  /** The action is under way: the button stays in place, disabled, and says so. */
  busy?: boolean;
  children: ReactNode;
}

export function buttonClass(variant: ButtonVariant = 'quiet'): string {
  return `btn btn--${variant}`;
}

export function Button({ variant = 'quiet', busy = false, disabled, children, type, ...rest }: ButtonProps) {
  return (
    <button
      {...rest}
      type={type ?? 'button'}
      className={buttonClass(variant)}
      disabled={disabled === true || busy}
      aria-busy={busy || undefined}
    >
      {children}
    </button>
  );
}
