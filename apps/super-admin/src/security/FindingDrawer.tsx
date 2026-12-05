import { isApiError } from '@storeplix/api-client';
import {
  FINDING_LIMITS,
  FINDING_STATUSES,
  FINDING_STATUS_LABELS,
  type FindingEvent,
  type FindingRuleViolation,
  type FindingStatus,
  type SecurityFinding,
  type SecurityFindingUpdateInput,
} from '@storeplix/types';
import { Badge, Button, ChoiceCard, Drawer, Input, Select, Skeleton, cn } from '@storeplix/ui';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Check } from 'lucide-react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { LoggedAs } from '../components/LoggedAs';
import { ErrorState } from '../components/States';
import { TextArea } from '../health/fields';
import { healthKeys } from '../health/queries';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { useCan } from '../lib/permissions';
import { useToast } from '../lib/toast';
import {
  FINDING_SEVERITY_LABELS,
  FINDING_STATUS_HINTS,
  addDays,
  dayTime,
  findingSeverityTone,
  longDay,
  retestText,
  securityKeys,
  shortDay,
  slaDueDate,
  slaHint,
  todayInDhaka,
} from './format';

const L = FINDING_LIMITS;
type Errors = Partial<Record<'status' | 'owner_id' | 'due_on' | 'note' | 'retest_at' | 'retest_by' | 'linked_fix' | 'accepted_until' | 'accepted_reason', string>>;

const RULE_FIELDS: Record<FindingRuleViolation, { field: keyof Errors; message: string }> = {
  note_required: { field: 'note', message: `Add a note of at least ${L.noteMin} characters.` },
  retest_required: { field: 'retest_at', message: 'Fixed needs a passed retest: the retest date and who ran it.' },
  acceptance_expiry: { field: 'accepted_until', message: `Accepted risk needs an expiry within ${L.acceptedMaxDays} days.` },
  acceptance_reason: { field: 'accepted_reason', message: 'Accepted risk needs a reason.' },
  acceptance_forbidden: { field: 'status', message: 'Only staff with the Platform settings permission can accept a risk.' },
};

/** 422 → field errors: `finding_rule` by `details.rule`, `validation_failed` by field (`retest.at` → `retest_at`). */
function findingErrors(error: unknown): Errors {
  if (!isApiError(error) || error.status !== 422) return {};
  if (error.code === 'finding_rule') {
    const rule = error.details?.rule as FindingRuleViolation | undefined;
    const hit = rule ? RULE_FIELDS[rule] : undefined;
    return hit ? { [hit.field]: hit.message } : { note: error.message };
  }
  const out: Errors = {};
  for (const [k, v] of Object.entries(error.fieldErrors ?? {})) {
    const key = k.replace('.', '_') as keyof Errors;
    out[key] = v[0];
  }
  return out;
}

const isConflict = (e: unknown) => isApiError(e) && e.status === 409 && e.code === 'finding_conflict';

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3 text-body">
      <dt className="w-[130px] shrink-0 text-text-secondary">{label}</dt>
      <dd className="min-w-0 flex-1 font-medium break-words text-text-primary">{children}</dd>
    </div>
  );
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="text-caption font-medium text-text-muted uppercase">{children}</h3>;
}

function eventText(e: FindingEvent): string {
  const status = (s: string | null) => (s && s in FINDING_STATUS_LABELS ? FINDING_STATUS_LABELS[s as FindingStatus] : (s ?? '—'));
  const quote = e.note ? ` · “${e.note}”` : '';
  switch (e.kind) {
    case 'imported':
      return 'Opened from the vendor report';
    case 'status':
      return `${status(e.from)} → ${status(e.to)}${quote}`;
    case 'owner':
      return `Owner → ${e.to ?? 'nobody'}${quote}`;
    case 'due':
      return `Due → ${e.to ? shortDay(e.to) : 'none'}${quote}`;
    case 'retest':
      return `Retest → ${e.to ?? '—'}${quote}`;
    default:
      return e.note ?? 'Note';
  }
}

/** Keeps the note across a 409 Reload (the body remounts on the new `version`); dropped when the drawer closes. */
const draftNotes = new Map<string, string>();

// Drawer · Pentest finding 2167:12189 (PHASE-9D §7, `manage_incidents`), deep-linked by `?finding=<id>`: header
// "PT-n · title" + severity pill, "Pentest · report § · found {date}"; read-only Finding block; Update form 2169:13307
// (status cards 2169:13275, owner 2169:13289, due date 2169:13295 defaulting from the SLA, required note 2169:13301);
// History; Description; Status rules; footer Logged as + Cancel / Save changes. 409 → banner 2169:13353 with Reload.
export function FindingDrawer({ findingId, onClose }: { findingId: string; onClose: () => void }) {
  const query = useQuery({
    queryKey: securityKeys.finding(findingId),
    queryFn: () => api.admin.security.findings.get(findingId),
    retry: false,
  });
  const f = query.data;
  const formId = useId();
  const saving = useIsMutating({ mutationKey: ['finding-save', findingId] }) > 0;
  useEffect(() => () => void draftNotes.delete(findingId), [findingId]);
  return (
    <Drawer
      open
      onClose={onClose}
      width={520}
      title={
        f ? (
          <span className="flex min-w-0 items-center gap-2.5">
            <span className="truncate">
              {f.ref} · {f.title}
            </span>
            <Badge size="sm" dot tone={findingSeverityTone[f.severity]}>
              {FINDING_SEVERITY_LABELS[f.severity]}
            </Badge>
          </span>
        ) : (
          'Pentest finding'
        )
      }
      description={f ? [f.pentest_label, f.report_ref, `found ${shortDay(f.found_on)}`].filter(Boolean).join(' · ') : undefined}
      footer={
        <>
          <span className="flex min-w-0 flex-1">
            <LoggedAs />
          </span>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {f && (
            <Button type="submit" form={formId} loading={saving}>
              Save changes
            </Button>
          )}
        </>
      }
    >
      {query.isPending ? (
        <div role="status" aria-label="Loading finding" className="flex flex-col gap-3 px-7 py-5">
          <Skeleton className="h-4 w-1/3" />
          <Skeleton className="h-32 w-full rounded-lg" />
          <Skeleton className="h-48 w-full rounded-lg" />
        </div>
      ) : query.isError ? (
        <ErrorState error={query.error} onRetry={() => void query.refetch()} title="We couldn’t load this finding" />
      ) : (
        f && <FindingBody key={f.version} finding={f} formId={formId} onSaved={onClose} reload={() => query.refetch()} />
      )}
    </Drawer>
  );
}

function FindingBody({ finding: f, formId, onSaved, reload }: { finding: SecurityFinding; formId: string; onSaved: () => void; reload: () => Promise<unknown> }) {
  const can = useCan();
  const qc = useQueryClient();
  const toast = useToast();
  const mayAccept = can('manage_settings');
  const today = todayInDhaka();
  const slaDue = slaDueDate(f.found_on, f.severity);

  const [status, setStatus] = useState<FindingStatus>(f.status);
  const [ownerId, setOwnerId] = useState(f.owner?.id ?? '');
  const [dueOn, setDueOn] = useState(f.due_on ?? slaDue ?? '');
  const [note, setNote] = useState(draftNotes.get(f.id) ?? '');
  const [retestAt, setRetestAt] = useState(f.retest.status === 'passed' ? (f.retest.at ?? '') : '');
  const [retestBy, setRetestBy] = useState(f.retest.status === 'passed' ? (f.retest.by ?? '') : '');
  const [linkedFix, setLinkedFix] = useState(f.linked_fix ?? '');
  const [acceptedUntil, setAcceptedUntil] = useState(f.accepted_until ?? '');
  const [acceptedReason, setAcceptedReason] = useState(f.accepted_reason ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const [reloading, setReloading] = useState(false);
  const owners = useQuery({ queryKey: healthKeys.owners, queryFn: () => api.admin.incidents.owners(), staleTime: 5 * 60_000 });

  const clear = (k: keyof Errors) => setErrors((x) => ({ ...x, [k]: undefined }));

  const body = (): SecurityFindingUpdateInput => {
    const input: SecurityFindingUpdateInput = { version: f.version, note: note.trim() };
    if (status !== f.status) input.status = status;
    if ((ownerId || null) !== (f.owner?.id ?? null)) input.owner_id = ownerId || null;
    if ((dueOn || null) !== f.due_on) input.due_on = dueOn || null;
    if ((linkedFix.trim() || null) !== f.linked_fix) input.linked_fix = linkedFix.trim() || null;
    if (status === 'fixed' && (f.status !== 'fixed' || f.retest.at !== retestAt || f.retest.by !== retestBy.trim())) {
      input.retest = { status: 'passed', at: retestAt, by: retestBy.trim() };
    }
    if (status === 'accepted_risk') {
      input.accepted_until = acceptedUntil;
      input.accepted_reason = acceptedReason.trim();
    }
    return input;
  };

  const save = useMutation({
    mutationKey: ['finding-save', f.id],
    mutationFn: () => api.admin.security.findings.update(f.id, body()),
    onSuccess: (updated) => {
      draftNotes.delete(f.id);
      qc.setQueryData(securityKeys.finding(f.id), updated);
      void qc.invalidateQueries({ queryKey: securityKeys.findings });
      void qc.invalidateQueries({ queryKey: securityKeys.overview });
      toast(`${updated.ref} saved · added to its history and the audit log`);
      onSaved();
    },
    onError: (e) => setErrors(findingErrors(e)),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    const n = note.trim();
    if (n.length < L.noteMin) next.note = `Add a note of at least ${L.noteMin} characters.`;
    else if (n.length > L.noteMax) next.note = `Keep the note under ${L.noteMax.toLocaleString('en-IN')} characters.`;
    if (linkedFix.trim().length > L.linkedFixMax) next.linked_fix = `Keep it under ${L.linkedFixMax} characters.`;
    if (status === 'fixed') {
      if (!retestAt) next.retest_at = 'Fixed needs a passed retest: add the retest date.';
      else if (retestAt > today) next.retest_at = 'The retest date can’t be in the future.';
      if (!retestBy.trim()) next.retest_by = 'Who ran the retest (vendor or person).';
    }
    if (status === 'accepted_risk') {
      if (!mayAccept) next.status = RULE_FIELDS.acceptance_forbidden.message;
      if (!acceptedReason.trim()) next.accepted_reason = 'Accepted risk needs a reason.';
      if (!acceptedUntil) next.accepted_until = 'Accepted risk needs an expiry date.';
      else if (acceptedUntil <= today || acceptedUntil > addDays(today, L.acceptedMaxDays))
        next.accepted_until = `Pick a date within the next ${L.acceptedMaxDays} days.`;
    }
    setErrors(next);
    if (Object.values(next).some(Boolean)) return;
    save.mutate();
  };

  const doReload = async () => {
    setReloading(true);
    draftNotes.set(f.id, note);
    try {
      await reload();
      save.reset();
    } finally {
      setReloading(false);
    }
  };

  const retest = retestText(f.retest);
  const conflict = isConflict(save.error);
  const otherError = save.error && !conflict && !Object.values(findingErrors(save.error)).some(Boolean);

  return (
    <div className="flex flex-col gap-5 px-5 py-5 sm:px-7">
      <section aria-label="Finding" className="flex flex-col gap-2">
        <Heading>Finding</Heading>
        <dl className="flex flex-col gap-2">
          <Fact label="Area">{f.area}</Fact>
          <Fact label="Severity">
            {FINDING_SEVERITY_LABELS[f.severity]}
            {f.cvss !== null ? ` · CVSS ${f.cvss.toFixed(1)} (vendor score)` : ''}
          </Fact>
          <Fact label="Found">
            {longDay(f.found_on)} · {f.pentest_label}
          </Fact>
          <Fact label="Linked fix">{f.linked_fix ?? '—'}</Fact>
          <Fact label="Retest">
            {retest.text}
            {f.retest.by ? ` · ${f.retest.by}` : ''}
          </Fact>
          <Fact label="Reference">{f.report_ref} · stored privately, not uploaded here</Fact>
          {f.status === 'accepted_risk' && f.accepted_until && <Fact label="Accepted until">{longDay(f.accepted_until)}</Fact>}
        </dl>
      </section>

      <form id={formId} noValidate onSubmit={submit} aria-label="Update finding" className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-body font-medium text-text-primary">Status</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {FINDING_STATUSES.map((s) => {
              const locked = s === 'accepted_risk' && !mayAccept && f.status !== 'accepted_risk';
              return (
                <ChoiceCard
                  key={s}
                  name={`${formId}-status`}
                  value={s}
                  checked={status === s}
                  disabled={locked}
                  onChange={() => {
                    setStatus(s);
                    clear('status');
                  }}
                  title={FINDING_STATUS_LABELS[s]}
                  detail={locked ? 'Needs the Platform settings permission' : `${FINDING_STATUS_HINTS[s]}${s === f.status ? ' · current' : ''}`}
                />
              );
            })}
          </div>
          {errors.status && <p className="text-caption text-danger">{errors.status}</p>}
        </fieldset>

        {status === 'fixed' && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Input
              label="Retest passed on"
              type="date"
              value={retestAt}
              max={today}
              onChange={(e) => {
                setRetestAt(e.target.value);
                clear('retest_at');
              }}
              error={errors.retest_at}
            />
            <Input
              label="Retested by"
              value={retestBy}
              maxLength={120}
              placeholder="Vendor or person"
              onChange={(e) => {
                setRetestBy(e.target.value);
                clear('retest_by');
              }}
              error={errors.retest_by}
            />
          </div>
        )}

        {status === 'accepted_risk' && (
          <>
            <TextArea
              label="Why the risk is accepted"
              value={acceptedReason}
              maxLength={L.noteMax}
              onChange={(e) => {
                setAcceptedReason(e.target.value);
                clear('accepted_reason');
              }}
              error={errors.accepted_reason}
              hint="Signed off by the product owner. Reviewed at the next pentest."
            />
            <Input
              label="Accepted until"
              type="date"
              value={acceptedUntil}
              min={addDays(today, 1)}
              max={addDays(today, L.acceptedMaxDays)}
              onChange={(e) => {
                setAcceptedUntil(e.target.value);
                clear('accepted_until');
              }}
              error={errors.accepted_until}
              hint={`At most ${L.acceptedMaxDays} days from today.`}
            />
          </>
        )}

        <Select
          label="Owner"
          value={ownerId}
          onChange={(e) => {
            setOwnerId(e.target.value);
            clear('owner_id');
          }}
          error={errors.owner_id}
          hint="A platform team member who can manage incidents."
        >
          <option value="">No owner</option>
          {f.owner && !owners.data?.some((o) => o.user.id === f.owner!.id) && <option value={f.owner.id}>{f.owner.name}</option>}
          {owners.data?.map((o) => (
            <option key={o.user.id} value={o.user.id}>
              {o.is_you ? `You · ${o.user.name}` : o.user.name}
            </option>
          ))}
        </Select>

        <Input
          label="Due date"
          type="date"
          value={dueOn}
          onChange={(e) => {
            setDueOn(e.target.value);
            clear('due_on');
          }}
          error={errors.due_on}
          hint={`${slaHint()}.${!f.due_on && slaDue ? ' Pre-filled from the SLA.' : ''}`}
        />

        <Input
          label="Linked fix"
          value={linkedFix}
          maxLength={L.linkedFixMax + 20}
          placeholder="PR #418 · preview goes through the shared sanitizer"
          onChange={(e) => {
            setLinkedFix(e.target.value);
            clear('linked_fix');
          }}
          error={errors.linked_fix}
        />

        <TextArea
          label="Note · required"
          value={note}
          maxLength={L.noteMax}
          onChange={(e) => {
            setNote(e.target.value);
            clear('note');
          }}
          error={errors.note}
          hint={`At least ${L.noteMin} characters. Added to the finding history and audit_logs.`}
        />

        {conflict && (
          // 409 banner 2169:13353.
          <div role="alert" className="flex flex-col gap-2 rounded-lg bg-danger-bg px-3.5 py-3 text-body text-text-primary sm:flex-row sm:items-center">
            <AlertTriangle aria-hidden className="size-4 shrink-0 text-danger" />
            <span className="min-w-0 flex-1">Couldn’t save the finding — someone else changed it. Reload to see their change, then try again.</span>
            <Button size="sm" variant="secondary" loading={reloading} onClick={() => void doReload()}>
              Reload
            </Button>
          </div>
        )}
        {otherError && (
          <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-body text-danger">
            {errorMessage(save.error)}
          </p>
        )}
      </form>

      <section aria-label="History" className="flex flex-col gap-2">
        <Heading>History</Heading>
        {f.history.length === 0 ? (
          <p className="text-body text-text-secondary">No changes yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {f.history.map((e, i) => (
              <li key={i} className="flex gap-2 text-body text-text-primary">
                <Check aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                <span className="min-w-0 flex-1 break-words">
                  {eventText(e)} · {dayTime(e.at)}
                  {e.actor ? ` · ${e.actor.name}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Description" className="flex flex-col gap-2">
        <Heading>Description</Heading>
        {/* Plain text from the vendor report — never HTML. */}
        <p className="text-body font-medium whitespace-pre-line text-text-primary">{f.description}</p>
      </section>

      <div className={cn('flex flex-col gap-1 rounded-[10px] bg-info-bg px-3.5 py-3 text-caption')}>
        <span className="font-medium text-info">Status rules</span>
        <span className="text-text-primary">
          Fixed needs a passed retest (date + who). Accepted risk needs a reason and an expiry within {L.acceptedMaxDays} days, needs the Platform settings
          permission and is reviewed at the next pentest. Severity and description come from the report and cannot be edited.
        </span>
      </div>
    </div>
  );
}
