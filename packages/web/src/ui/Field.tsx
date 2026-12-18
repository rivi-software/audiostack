import { createContext, useContext, useEffect, useId, useState, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { cx } from '../lib/cx.ts';

interface FieldContextValue {
  id: string;
  describedBy: string | undefined;
  invalid: boolean;
}
const FieldContext = createContext<FieldContextValue | null>(null);

function useFieldProps(): { id?: string; 'aria-describedby'?: string; 'aria-invalid'?: true } {
  const field = useContext(FieldContext);
  if (!field) return {};
  return { id: field.id, 'aria-describedby': field.describedBy, 'aria-invalid': field.invalid || undefined };
}

export interface FieldProps {
  label: string;
  /** Help text under the control. */
  hint?: ReactNode;
  /** Validation message; replaces the hint and marks the control invalid. */
  error?: string | null;
  children: ReactNode;
  className?: string;
}

/** A labelled form row. The control inside picks up id, description and invalid state on its own. */
export function Field({ label, hint, error, children, className }: FieldProps) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = error ? errorId : hint ? hintId : undefined;
  return (
    <FieldContext.Provider value={{ id, describedBy, invalid: Boolean(error) }}>
      <div className={cx('min-w-0', className)}>
        <label htmlFor={id} className="mb-1 block text-[13px] font-medium text-ink-2">
          {label}
        </label>
        {children}
        {error ? (
          <p id={errorId} role="alert" className="mt-1 text-[13px] font-medium text-critical-ink">
            {error}
          </p>
        ) : hint ? (
          <p id={hintId} className="mt-1 text-[13px] text-ink-3">
            {hint}
          </p>
        ) : null}
      </div>
    </FieldContext.Provider>
  );
}

const CONTROL =
  'h-9 min-w-0 rounded-md border border-line-strong bg-raised px-2.5 text-sm text-ink placeholder:text-muted ' +
  'disabled:cursor-not-allowed disabled:opacity-60 aria-[invalid=true]:border-critical aria-[invalid=true]:outline-critical';

/** Controls fill their container unless the caller sets a width of its own. */
function control(className: string | undefined, ...extra: (string | false | undefined)[]): string {
  const hasWidth = /(^|\s)w-/.test(className ?? '');
  return cx(CONTROL, !hasWidth && 'w-full', ...extra, className);
}

export interface TextInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> {
  value: string;
  onChange: (value: string) => void;
  mono?: boolean;
}

export function TextInput({ value, onChange, mono, className, ...rest }: TextInputProps) {
  const field = useFieldProps();
  return (
    <input
      {...field}
      {...rest}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={control(className, mono && 'font-mono text-[13px]')}
    />
  );
}

export interface NumberInputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'type'> {
  value: number;
  onChange: (value: number) => void;
  /** Unit shown inside the control, for example "s" or "dB". */
  suffix?: string;
}

/** Number field that lets the user type freely and reports a value only when it parses. */
export function NumberInput({ value, onChange, suffix, className, ...rest }: NumberInputProps) {
  const field = useFieldProps();
  const [text, setText] = useState(String(value));
  useEffect(() => {
    // Follow outside changes (discard, server answer) unless the text already means the same number.
    setText((current) => (Number(current) === value && current.trim() !== '' ? current : String(value)));
  }, [value]);
  return (
    <div className="relative">
      <input
        {...field}
        {...rest}
        type="number"
        inputMode="decimal"
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const parsed = Number(event.target.value);
          if (event.target.value.trim() !== '' && Number.isFinite(parsed)) onChange(parsed);
        }}
        onBlur={() => setText(String(value))}
        className={control(className, 'nums', suffix && 'pr-10')}
      />
      {suffix ? (
        <span aria-hidden className="pointer-events-none absolute inset-y-0 right-2.5 flex items-center text-[13px] text-ink-3">
          {suffix}
        </span>
      ) : null}
    </div>
  );
}

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
}

export interface SelectProps<T extends string | number> {
  value: T;
  onChange: (value: T) => void;
  options: SelectOption<T>[];
  className?: string;
  disabled?: boolean;
  'aria-label'?: string;
}

export function Select<T extends string | number>({ value, onChange, options, className, ...rest }: SelectProps<T>) {
  const field = useFieldProps();
  return (
    <select
      {...field}
      {...rest}
      value={String(value)}
      onChange={(event) => {
        const picked = options.find((option) => String(option.value) === event.target.value);
        if (picked) onChange(picked.value);
      }}
      className={control(className, 'cursor-pointer pr-7')}
    >
      {options.map((option) => (
        <option key={String(option.value)} value={String(option.value)} disabled={option.disabled}>
          {option.label}
        </option>
      ))}
    </select>
  );
}

export interface TextareaProps extends Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'onChange' | 'value'> {
  value: string;
  onChange: (value: string) => void;
}

export function Textarea({ value, onChange, className, ...rest }: TextareaProps) {
  const field = useFieldProps();
  return (
    <textarea
      {...field}
      {...rest}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      className={control(className, 'h-auto min-h-[4.5rem] py-2')}
    />
  );
}

export interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  description?: ReactNode;
  disabled?: boolean;
  /** Hide the visible label (it stays as the accessible name). */
  compact?: boolean;
}

/** On/off switch. The state is written out next to it, so it never depends on colour. */
export function Toggle({ checked, onChange, label, description, disabled, compact }: ToggleProps) {
  const id = useId();
  return (
    <div className={cx('flex items-start gap-3', disabled && 'opacity-60')}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={compact ? label : undefined}
        aria-labelledby={compact ? undefined : `${id}-label`}
        aria-describedby={description ? `${id}-desc` : undefined}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={cx(
          'relative mt-0.5 inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors disabled:cursor-not-allowed',
          checked ? 'border-transparent bg-[light-dark(#256abf,#3987e5)]' : 'border-line-strong bg-sunken',
        )}
      >
        <span
          aria-hidden
          className={cx(
            'inline-block size-3.5 rounded-full shadow-sm transition-transform',
            checked ? 'translate-x-[1.125rem] bg-white' : 'translate-x-0.5 bg-ink-3',
          )}
        />
      </button>
      {compact ? (
        <span aria-hidden className="nums mt-0.5 w-6 text-[13px] text-ink-3">
          {checked ? 'On' : 'Off'}
        </span>
      ) : (
        <div className="min-w-0">
          <div id={`${id}-label`} className="text-sm font-medium text-ink">
            {label} <span className="font-normal text-ink-3">({checked ? 'on' : 'off'})</span>
          </div>
          {description ? (
            <div id={`${id}-desc`} className="mt-0.5 text-[13px] text-ink-3">
              {description}
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
