import type { AuditChange, AuditValue } from '@storeplix/types';
import { Badge, cn } from '@storeplix/ui';

/** Placeholder text for values the API never sends (P9D-21): secrets/contacts, or only the field name is known. */
export const REDACTED = '[redacted]';
export const NOT_RECORDED = '(not recorded)';

type Side = 'before' | 'after';

function display(change: AuditChange, side: Side): AuditValue {
  if (change.kind === 'redacted') return REDACTED;
  if (change.kind === 'changed') return NOT_RECORDED;
  return side === 'before' ? change.before : change.after;
}

/** Pretty JSON lines, one per field, so each changed field gets its own tinted line. */
function lines(changes: AuditChange[], side: Side): { text: string; change: AuditChange | null }[] {
  const out: { text: string; change: AuditChange | null }[] = [{ text: '{', change: null }];
  changes.forEach((c, i) => {
    const comma = i < changes.length - 1 ? ',' : '';
    out.push({ text: `  ${JSON.stringify(c.field)}: ${JSON.stringify(display(c, side))}${comma}`, change: c });
  });
  out.push({ text: '}', change: null });
  return out;
}

function Pane({ title, changes, side }: { title: string; changes: AuditChange[]; side: Side }) {
  const rows = lines(changes, side);
  return (
    <figure aria-label={title} className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border-default bg-surface-subtle">
      <figcaption className="border-b border-border-default px-3 py-2 text-caption font-medium text-text-secondary">{title}</figcaption>
      <pre className="max-h-72 overflow-auto py-2 text-caption leading-5 text-text-primary">
        {rows.map((r, i) => {
          // Lines with values get the removed / added tint; redacted and name-only lines stay neutral.
          const tinted = r.change?.kind === 'values';
          const mark = tinted ? (side === 'before' ? '−' : '+') : ' ';
          return (
            <div
              key={i}
              data-kind={r.change?.kind}
              className={cn('flex gap-2 px-2', tinted && (side === 'before' ? 'bg-danger-bg' : 'bg-success-bg'))}
            >
              <span aria-hidden className="w-6 shrink-0 text-right text-text-muted tabular-nums select-none">
                {i + 1}
              </span>
              <span aria-hidden className={cn('w-3 shrink-0 select-none', side === 'before' ? 'text-danger' : 'text-success')}>
                {mark}
              </span>
              <code className="font-mono whitespace-pre">{r.text}</code>
            </div>
          );
        })}
      </pre>
    </figure>
  );
}

// Expanded AuditLogRow 43:3961 "Diff · {subject}": header with the changed count, then Before / After JSON side by side
// (stacked below md, as in the mobile reference 2170:13131), built only from the API's `changes[]` (allowlisted,
// redacted, P9D-21) — never from raw `meta`.
export function AuditDiff({ changes, subject }: { changes: AuditChange[]; subject: string | null }) {
  const valued = changes.filter((c) => c.kind === 'values').length;
  const hidden = changes.length - valued;
  return (
    <section aria-label="Before and after" className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-body font-semibold text-text-primary">Diff{subject ? ` · ${subject}` : ''}</h4>
        <Badge size="sm" tone="warning">
          {changes.length} changed
        </Badge>
        {hidden > 0 && (
          <Badge size="sm" tone="neutral">
            {hidden} without values
          </Badge>
        )}
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <Pane title="Before" changes={changes} side="before" />
        <Pane title="After" changes={changes} side="after" />
      </div>
    </section>
  );
}
