import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from '../lib/cx.ts';

export interface TabItem<T extends string> {
  id: T;
  label: string;
  icon?: ReactNode;
  /** Number of problems on this tab (shown as a count with a warning mark). */
  errors?: number;
}

export interface TabsProps<T extends string> {
  tabs: TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  label: string;
}

/** Tab strip with arrow-key navigation. Scrolls sideways on narrow screens. */
export function Tabs<T extends string>({ tabs, value, onChange, label }: TabsProps<T>) {
  const refs = useRef(new Map<string, HTMLButtonElement>());

  const onKeyDown = (event: KeyboardEvent) => {
    const index = tabs.findIndex((tab) => tab.id === value);
    let next = -1;
    if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = tabs.length - 1;
    const target = tabs[next];
    if (!target) return;
    event.preventDefault();
    onChange(target.id);
    refs.current.get(target.id)?.focus();
  };

  return (
    <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className="scroll-thin -mb-px flex gap-1 overflow-x-auto">
      {tabs.map((tab) => {
        const selected = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(el) => {
              if (el) refs.current.set(tab.id, el);
              else refs.current.delete(tab.id);
            }}
            type="button"
            role="tab"
            id={`tab-${tab.id}`}
            aria-selected={selected}
            aria-controls={`panel-${tab.id}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(tab.id)}
            className={cx(
              'inline-flex h-10 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-sm font-medium transition-colors',
              selected ? 'border-accent text-ink' : 'border-transparent text-ink-3 hover:border-line-strong hover:text-ink',
            )}
          >
            {tab.icon ? <span aria-hidden className="inline-flex [&>svg]:size-4">{tab.icon}</span> : null}
            {tab.label}
            {tab.errors ? (
              <span className="nums ml-0.5 inline-flex h-4.5 min-w-4.5 items-center justify-center rounded-full bg-critical px-1 text-[11px] font-semibold text-white">
                <span className="sr-only">, </span>
                {tab.errors}
                <span className="sr-only"> {tab.errors === 1 ? 'problem' : 'problems'}</span>
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function TabPanel({ id, children, className }: { id: string; children: ReactNode; className?: string }) {
  return (
    <div role="tabpanel" id={`panel-${id}`} aria-labelledby={`tab-${id}`} className={className}>
      {children}
    </div>
  );
}
