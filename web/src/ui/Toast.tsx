import { createContext, type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';
import './Toast.css';

export type ToastTone = 'plain' | 'allow' | 'deny';

interface ToastItem {
  id: number;
  tone: ToastTone;
  message: string;
}

type Notify = (message: string, tone?: ToastTone) => void;

const ToastContext = createContext<Notify>(() => undefined);

/** How long a confirmation stays before it leaves by itself. */
const TOAST_MS = 6000;

/** Short confirmations of something the person just did ("Version 1 is live in test"). Announced politely. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<readonly ToastItem[]>([]);
  const nextId = useRef(0);

  const notify = useCallback<Notify>((message, tone = 'plain') => {
    nextId.current += 1;
    const id = nextId.current;
    setItems((current) => [...current, { id, tone, message }]);
    window.setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), TOAST_MS);
  }, []);

  const region = useMemo(
    () => (
      <div className="toasts" role="status" aria-live="polite">
        {items.map((item) => (
          <p key={item.id} className={`toast toast--${item.tone}`}>
            {item.message}
          </p>
        ))}
      </div>
    ),
    [items],
  );

  return (
    <ToastContext.Provider value={notify}>
      {children}
      {region}
    </ToastContext.Provider>
  );
}

export function useToast(): Notify {
  return useContext(ToastContext);
}
