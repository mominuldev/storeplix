import type { MonitoredComponentKey } from '@storeplix/types';
import { Button, Checkbox, Label, cn } from '@storeplix/ui';
import { ChevronDown } from 'lucide-react';
import { useId, useState, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { HEALTH_GROUP_LABELS, HEALTH_COMPONENTS, QUEUE_NAMES } from '@storeplix/types';
import { componentName } from './format';

// Textarea in the ReasonField style (45:4989): radius md, border-default, px 14 py 12, Body/14; hint or error below.
export function TextArea({
  label,
  hint,
  error,
  id,
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label: string; hint?: string; error?: string }) {
  const auto = useId();
  const fieldId = id ?? auto;
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={fieldId}>{label}</Label>
      <textarea
        id={fieldId}
        rows={3}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${fieldId}-help`}
        className={cn(
          'min-h-[76px] w-full resize-y rounded-md border bg-surface-card px-3.5 py-3 text-body text-text-primary outline-none placeholder:text-text-muted',
          'focus:border-brand-600 focus:shadow-[inset_0_0_0_1px_var(--color-brand-600),var(--shadow-focus)]',
          error ? 'border-danger' : 'border-border-default',
          className,
        )}
        {...props}
      />
      {(error ?? hint) && (
        <p id={`${fieldId}-help`} className={cn('text-caption', error ? 'text-danger' : 'text-text-secondary')}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}

/** "When you open it" / "After this update" summary box (2153:11184): surface-subtle, radius lg, label/value rows. */
export function SummaryBox({ title, rows }: { title: string; rows: { label: string; value: ReactNode }[] }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2.5 rounded-lg border border-border-default bg-surface-subtle px-4 py-3.5">
      <h3 className="text-body font-semibold text-text-primary">{title}</h3>
      {rows.map((r) => (
        <div key={r.label} className="flex items-center gap-2 text-body">
          <span className="min-w-0 flex-1 text-text-secondary">{r.label}</span>
          <span className="text-right font-medium text-text-primary">{r.value}</span>
        </div>
      ))}
    </section>
  );
}

const GROUPS: { heading: string; keys: MonitoredComponentKey[] }[] = [
  ...(Object.keys(HEALTH_GROUP_LABELS) as (keyof typeof HEALTH_GROUP_LABELS)[]).map((g) => ({
    heading: HEALTH_GROUP_LABELS[g],
    keys: HEALTH_COMPONENTS.filter((c) => c.group === g).map((c) => c.key as MonitoredComponentKey),
  })),
  { heading: 'Queues', keys: QUEUE_NAMES.map((q) => `queue:${q}` as MonitoredComponentKey) },
];

/**
 * Affected components (2153:11184): field showing the picked names; opens the monitored list (20 components + 15
 * queues) as grouped checkboxes. 1–20 picks.
 */
export function ComponentPicker({
  value,
  onChange,
  error,
  hint = 'Pick one or more from the monitored list. Their cards link to this incident.',
}: {
  value: MonitoredComponentKey[];
  onChange: (value: MonitoredComponentKey[]) => void;
  error?: string;
  hint?: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const toggle = (key: MonitoredComponentKey) => onChange(value.includes(key) ? value.filter((k) => k !== key) : [...value, key]);
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={`${id}-field`}>Affected components</Label>
      <button
        id={`${id}-field`}
        type="button"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-invalid={error ? true : undefined}
        aria-describedby={`${id}-help`}
        onClick={() => setOpen((o) => !o)}
        className={cn(
          'flex min-h-11 w-full items-center gap-2 rounded-md border bg-surface-card px-3.5 py-2 text-left text-body outline-none focus-visible:shadow-focus',
          error ? 'border-danger' : 'border-border-default',
        )}
      >
        <span className={cn('min-w-0 flex-1', value.length ? 'text-text-primary' : 'text-text-muted')}>
          {value.length ? value.map(componentName).join(', ') : 'Choose components'}
        </span>
        <ChevronDown aria-hidden className={cn('size-[18px] shrink-0 text-text-muted transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div id={`${id}-list`} role="group" aria-label="Monitored components" className="flex max-h-64 flex-col gap-3 overflow-y-auto rounded-md border border-border-default p-3">
          {GROUPS.map((g) => (
            <fieldset key={g.heading} className="flex flex-col gap-2">
              <legend className="mb-1 text-caption font-medium text-text-muted uppercase">{g.heading}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {g.keys.map((k) => (
                  <Checkbox key={k} label={componentName(k)} checked={value.includes(k)} onChange={() => toggle(k)} />
                ))}
              </div>
            </fieldset>
          ))}
          <div className="flex justify-end">
            <Button size="sm" variant="secondary" onClick={() => setOpen(false)}>
              Done
            </Button>
          </div>
        </div>
      )}
      <p id={`${id}-help`} className={cn('text-caption', error ? 'text-danger' : 'text-text-secondary')}>
        {error ?? hint}
      </p>
    </div>
  );
}
