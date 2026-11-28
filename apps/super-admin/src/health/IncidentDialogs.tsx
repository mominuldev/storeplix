import { isApiError } from '@storeplix/api-client';
import {
  INCIDENT_CAUSE_LABELS,
  INCIDENT_LIMITS,
  INCIDENT_SEVERITIES,
  type Incident,
  type IncidentCause,
  type IncidentOpenStatus,
  type IncidentSeverity,
  type MonitoredComponentKey,
} from '@storeplix/types';
import { Button, ChoiceCard, Dialog, Input, Select } from '@storeplix/ui';
import { useMutation, useQuery } from '@tanstack/react-query';
import { AlertTriangle, Check, MessageCircle } from 'lucide-react';
import { useId, useState } from 'react';
import { useAuth } from '../auth/AuthProvider';
import { LoggedAs } from '../components/LoggedAs';
import { api } from '../lib/api';
import { errorMessage } from '../lib/errors';
import { ComponentPicker, SummaryBox, TextArea } from './fields';
import {
  CAUSE_HINTS,
  INCIDENT_STATUS_HINTS,
  INCIDENT_STATUS_LABELS,
  OPEN_STATUSES,
  SEVERITY_OPTIONS,
  SEVERITY_SHORT,
  clock,
  duration,
  fromDhakaInput,
  isIncidentConflict,
  toDhakaInput,
} from './format';
import { healthKeys } from './queries';

const L = INCIDENT_LIMITS;
type Errors = Record<string, string | undefined>;


/** Field errors from a 422, mapped onto our field names. */
function fieldErrors(error: unknown): Errors {
  if (!isApiError(error) || error.status !== 422) return {};
  const out: Errors = {};
  if (error.code === 'incident_owner_invalid') out.owner_id = errorMessageFor(error);
  for (const [k, v] of Object.entries(error.fieldErrors ?? {})) out[k.split('.')[0]!] = v[0];
  return out;
}

function errorMessageFor(error: unknown): string {
  if (isApiError(error)) {
    if (error.code === 'incident_owner_invalid') return 'This person can’t own incidents. Pick someone with “Manage incidents”.';
    if (error.code === 'incident_resolved') return 'This incident is already resolved.';
    if (error.code === 'incident_conflict') return 'Someone else changed this incident.';
  }
  return errorMessage(error);
}

/** Inline 409 state (2154:11336): "Couldn’t … " + explanation + Reload. */
function ConflictNotice({ title, onReload, reloading }: { title: string; onReload: () => void; reloading?: boolean }) {
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-md bg-danger-bg px-3 py-2.5 text-body text-danger sm:flex-row sm:items-center">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold">{title}</span>
        <span className="text-caption">Your text is kept. Another admin may have changed or resolved this incident — reload to see the latest status.</span>
      </span>
      <Button size="sm" onClick={onReload} loading={reloading}>
        Reload
      </Button>
    </div>
  );
}

function MutationError({ error, conflictTitle, onReload, reloading }: { error: unknown; conflictTitle: string; onReload: () => void; reloading?: boolean }) {
  if (!error) return null;
  if (isIncidentConflict(error)) return <ConflictNotice title={conflictTitle} onReload={onReload} reloading={reloading} />;
  if (isApiError(error) && error.status === 422 && Object.keys(fieldErrors(error)).length) return null;
  return (
    <p role="alert" className="rounded-md bg-danger-bg px-3 py-2 text-body text-danger">
      {errorMessageFor(error)}
    </p>
  );
}

function checkBody(body: string, label = 'Update'): string | undefined {
  const t = body.trim();
  if (t.length < L.bodyMin) return `${label} needs at least ${L.bodyMin} characters.`;
  if (t.length > L.bodyMax) return `Keep it under ${L.bodyMax.toLocaleString('en-IN')} characters.`;
  return undefined;
}

// Dialog · Open incident 2153:11184 (`manage_incidents`, §7.3). "Edit details" (§7.4) reuses it without Starting
// status and First update and adds Owner (active staff with `manage_incidents`, `GET /admin/incidents/owners`).
export function IncidentFormDialog({
  incident,
  onClose,
  onDone,
  onReload,
}: {
  /** Set = Edit details. */
  incident?: Incident;
  onClose: () => void;
  onDone: (incident: Incident) => void;
  /** Edit only: refetch the incident after a 409. */
  onReload?: () => Promise<unknown>;
}) {
  const formId = useId();
  const { user } = useAuth();
  const editing = !!incident;
  const [title, setTitle] = useState(incident?.title ?? '');
  const [severity, setSeverity] = useState<IncidentSeverity | null>(incident?.severity ?? null);
  const [components, setComponents] = useState<MonitoredComponentKey[]>(incident?.components.map((c) => c.key) ?? []);
  const [status, setStatus] = useState<'investigating' | 'identified'>('investigating');
  const [body, setBody] = useState('');
  const [ownerId, setOwnerId] = useState<string>(incident?.owner?.id ?? '');
  const [errors, setErrors] = useState<Errors>({});
  const [reloading, setReloading] = useState(false);
  const owners = useQuery({ queryKey: healthKeys.owners, queryFn: () => api.admin.incidents.owners(), enabled: editing, staleTime: 5 * 60_000 });

  const mutation = useMutation({
    mutationFn: () => {
      if (incident) {
        return api.admin.incidents.update(incident.id, {
          revision: incident.revision,
          title: title.trim(),
          severity: severity!,
          components,
          owner_id: ownerId || null,
        });
      }
      return api.admin.incidents.open({ title: title.trim(), severity: severity!, components, status, body: body.trim() });
    },
    onSuccess: onDone,
    onError: (e) => setErrors(fieldErrors(e)),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    const t = title.trim();
    if (t.length < L.titleMin) next.title = `Give it a title of at least ${L.titleMin} characters.`;
    else if (t.length > L.titleMax) next.title = `Keep the title under ${L.titleMax} characters.`;
    if (!severity) next.severity = 'Choose a severity.';
    if (components.length === 0) next.components = 'Pick at least one affected component.';
    else if (components.length > L.componentsMax) next.components = `Pick up to ${L.componentsMax} components.`;
    if (!editing) next.body = checkBody(body, 'The first update');
    setErrors(next);
    if (Object.values(next).some(Boolean)) return;
    mutation.mutate();
  };
  const reload = async () => {
    if (!onReload) return;
    setReloading(true);
    try {
      await onReload();
      mutation.reset();
    } finally {
      setReloading(false);
    }
  };

  return (
    <Dialog
      open
      size="lg"
      title={editing ? 'Edit details' : 'Open incident'}
      description={
        editing
          ? `${incident.reference} · changes are saved to the audit log; no timeline entry is posted.`
          : 'Alerts open incidents on their own. Open one by hand when you spot a problem first or want to track planned work.'
      }
      icon={<AlertTriangle />}
      iconClassName="bg-brand-50 text-brand-600"
      confirmLabel={editing ? 'Save details' : 'Open incident'}
      formId={formId}
      loading={mutation.isPending}
      footerStart={<LoggedAs suffix="saved to the audit log" />}
      onConfirm={() => undefined}
      onCancel={onClose}
    >
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Input
          label="Title"
          value={title}
          maxLength={L.titleMax + 20}
          placeholder="Pathao API latency degraded"
          onChange={(e) => {
            setTitle(e.target.value);
            if (errors.title) setErrors((x) => ({ ...x, title: undefined }));
          }}
          error={errors.title}
          hint="Short and specific. Shown in the incident list and the sidebar."
        />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-body font-medium text-text-primary">Severity · required</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {INCIDENT_SEVERITIES.map((s) => (
              <ChoiceCard
                key={s}
                name={`${formId}-severity`}
                value={s}
                checked={severity === s}
                onChange={() => {
                  setSeverity(s);
                  setErrors((x) => ({ ...x, severity: undefined }));
                }}
                title={SEVERITY_OPTIONS[s].title}
                detail={SEVERITY_OPTIONS[s].hint}
              />
            ))}
          </div>
          {errors.severity && <p className="text-caption text-danger">{errors.severity}</p>}
        </fieldset>
        <ComponentPicker
          value={components}
          onChange={(v) => {
            setComponents(v);
            if (errors.components) setErrors((x) => ({ ...x, components: undefined }));
          }}
          error={errors.components}
        />
        {editing ? (
          <Select
            label="Owner"
            value={ownerId}
            onChange={(e) => {
              setOwnerId(e.target.value);
              setErrors((x) => ({ ...x, owner_id: undefined }));
            }}
            error={errors.owner_id}
            hint="Staff with the “Manage incidents” permission."
          >
            <option value="">No owner</option>
            {incident.owner && !owners.data?.some((o) => o.user.id === incident.owner!.id) && (
              <option value={incident.owner.id}>{incident.owner.name}</option>
            )}
            {owners.data?.map((o) => (
              <option key={o.user.id} value={o.user.id}>
                {o.is_you ? `You · ${o.user.name}` : o.user.name}
              </option>
            ))}
          </Select>
        ) : (
          <>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-2 text-body font-medium text-text-primary">Starting status</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                {(['investigating', 'identified'] as const).map((s) => (
                  <ChoiceCard
                    key={s}
                    name={`${formId}-status`}
                    value={s}
                    checked={status === s}
                    onChange={() => setStatus(s)}
                    title={INCIDENT_STATUS_LABELS[s]}
                    detail={INCIDENT_STATUS_HINTS[s]}
                  />
                ))}
              </div>
            </fieldset>
            <TextArea
              label="First update"
              value={body}
              maxLength={L.bodyMax}
              onChange={(e) => {
                setBody(e.target.value);
                if (errors.body) setErrors((x) => ({ ...x, body: undefined }));
              }}
              error={errors.body}
              hint="Required, at least 10 characters. Posted as the first timeline entry. Internal to the Storeplix team."
            />
            <SummaryBox
              title="When you open it"
              rows={[
                { label: 'Incident number', value: 'Next in sequence' },
                { label: 'Owner', value: user ? `You · ${user.name}` : 'You' },
                { label: 'On-call admins', value: 'Emailed' },
              ]}
            />
          </>
        )}
        <MutationError error={mutation.error} conflictTitle="Couldn’t save the details" onReload={() => void reload()} reloading={reloading} />
      </form>
    </Dialog>
  );
}

type UpdateChoice = IncidentOpenStatus | 'keep';

// Dialog · Post update 2153:11336 (§7.5): Investigating / Identified / Monitoring (any open status, also backwards) or
// "Keep as {current}" (kind `update`); text 10–5,000; "After this update" summary.
export function PostUpdateDialog({
  incident,
  onClose,
  onDone,
  onReload,
}: {
  incident: Incident;
  onClose: () => void;
  onDone: (incident: Incident) => void;
  onReload: () => Promise<unknown>;
}) {
  const formId = useId();
  const current = incident.status;
  const [choice, setChoice] = useState<UpdateChoice>('keep');
  const [body, setBody] = useState('');
  const [error, setError] = useState<string>();
  const [reloading, setReloading] = useState(false);
  const target = choice === 'keep' ? null : choice === current ? null : choice;
  const mutation = useMutation({
    mutationFn: () => api.admin.incidents.postUpdate(incident.id, { revision: incident.revision, status: target, body: body.trim() }),
    onSuccess: onDone,
    onError: (e) => setError(fieldErrors(e).body),
  });
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const err = checkBody(body);
    setError(err);
    if (!err) mutation.mutate();
  };
  const reload = async () => {
    setReloading(true);
    try {
      await onReload();
      mutation.reset();
    } finally {
      setReloading(false);
    }
  };
  const currentLabel = INCIDENT_STATUS_LABELS[current];
  return (
    <Dialog
      open
      size="lg"
      title="Post update"
      description={`${incident.reference} · ${incident.title} · currently ${currentLabel}`}
      icon={<MessageCircle />}
      iconClassName="bg-brand-50 text-brand-600"
      confirmLabel="Post update"
      formId={formId}
      loading={mutation.isPending}
      footerStart={<LoggedAs suffix="saved to the audit log" />}
      onConfirm={() => undefined}
      onCancel={onClose}
    >
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-body font-medium text-text-primary">Status</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {OPEN_STATUSES.map((s) => (
              <ChoiceCard
                key={s}
                name={`${formId}-status`}
                value={s}
                checked={choice === s}
                onChange={() => setChoice(s)}
                title={INCIDENT_STATUS_LABELS[s]}
                detail={INCIDENT_STATUS_HINTS[s]}
              />
            ))}
            <ChoiceCard
              name={`${formId}-status`}
              value="keep"
              checked={choice === 'keep'}
              onChange={() => setChoice('keep')}
              title={`Keep as ${currentLabel}`}
              detail="Just add information"
            />
          </div>
        </fieldset>
        <TextArea
          label="Update"
          value={body}
          maxLength={L.bodyMax}
          onChange={(e) => {
            setBody(e.target.value);
            if (error) setError(undefined);
          }}
          error={error}
          hint="Required, at least 10 characters. Internal to the Storeplix team."
        />
        <SummaryBox
          title="After this update"
          rows={[
            { label: 'Status', value: target ? `${currentLabel} → ${INCIDENT_STATUS_LABELS[target]}` : `Stays ${currentLabel}` },
            { label: 'Timeline', value: 'New entry at the top' },
            { label: 'Incident', value: 'Stays open until you resolve it' },
          ]}
        />
        <MutationError error={mutation.error} conflictTitle="Couldn’t post the update" onReload={() => void reload()} reloading={reloading} />
      </form>
    </Dialog>
  );
}

const CAUSES = Object.keys(INCIDENT_CAUSE_LABELS) as IncidentCause[];

// Dialog · Resolve incident 2153:11477 (§7.7): Impact ended at (Dhaka time, ≥ start, ≤ now), cause, resolution summary
// (final timeline entry); summary box with the duration and the still-firing note.
export function ResolveDialog({
  incident,
  onClose,
  onDone,
  onReload,
  now = () => new Date(),
}: {
  incident: Incident;
  onClose: () => void;
  onDone: (incident: Incident) => void;
  onReload: () => Promise<unknown>;
  now?: () => Date;
}) {
  const formId = useId();
  const [endedAt, setEndedAt] = useState(() => toDhakaInput(now()));
  const [cause, setCause] = useState<IncidentCause | null>(null);
  const [summary, setSummary] = useState('');
  const [errors, setErrors] = useState<Errors>({});
  const [reloading, setReloading] = useState(false);
  const endedIso = fromDhakaInput(endedAt);
  const mutation = useMutation({
    mutationFn: () => api.admin.incidents.resolve(incident.id, { revision: incident.revision, impact_ended_at: endedIso!, cause: cause!, summary: summary.trim() }),
    onSuccess: onDone,
    onError: (e) => setErrors(fieldErrors(e)),
  });
  const started = new Date(incident.started_at).getTime();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    if (!endedIso) next.impact_ended_at = 'Enter when the impact ended.';
    else if (new Date(endedIso).getTime() < Math.floor(started / 60_000) * 60_000) next.impact_ended_at = `Can’t be before the start (${clock(incident.started_at)}).`;
    else if (new Date(endedIso).getTime() > now().getTime()) next.impact_ended_at = 'Can’t be in the future.';
    if (!cause) next.cause = 'Choose a cause.';
    next.summary = checkBody(summary, 'The resolution summary');
    setErrors(next);
    if (Object.values(next).some(Boolean)) return;
    mutation.mutate();
  };
  const reload = async () => {
    setReloading(true);
    try {
      await onReload();
      mutation.reset();
    } finally {
      setReloading(false);
    }
  };
  const lasted = endedIso ? Math.max(0, (new Date(endedIso).getTime() - started) / 1000) : null;
  return (
    <Dialog
      open
      size="lg"
      title={`Resolve ${incident.reference}`}
      description={`${incident.title} · open ${duration(incident.duration_seconds)} · ${SEVERITY_SHORT[incident.severity]}`}
      icon={<Check />}
      iconClassName="bg-brand-50 text-brand-600"
      confirmLabel="Resolve incident"
      formId={formId}
      loading={mutation.isPending}
      footerStart={<LoggedAs suffix="saved to the audit log" />}
      onConfirm={() => undefined}
      onCancel={onClose}
    >
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Input
          label="Impact ended at"
          type="datetime-local"
          value={endedAt}
          max={toDhakaInput(now())}
          onChange={(e) => {
            setEndedAt(e.target.value);
            setErrors((x) => ({ ...x, impact_ended_at: undefined }));
          }}
          trailing={<span className="text-body text-text-muted">BST</span>}
          error={errors.impact_ended_at}
          hint={`Used for the duration, mean time to resolve and uptime. Can’t be before the start (${clock(incident.started_at)}) or in the future.`}
        />
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-body font-medium text-text-primary">Cause · required</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {CAUSES.map((c) => (
              <ChoiceCard
                key={c}
                name={`${formId}-cause`}
                value={c}
                checked={cause === c}
                onChange={() => {
                  setCause(c);
                  setErrors((x) => ({ ...x, cause: undefined }));
                }}
                title={INCIDENT_CAUSE_LABELS[c]}
                detail={CAUSE_HINTS[c]}
              />
            ))}
          </div>
          {errors.cause && <p className="text-caption text-danger">{errors.cause}</p>}
        </fieldset>
        <TextArea
          label="Resolution summary"
          value={summary}
          maxLength={L.bodyMax}
          onChange={(e) => {
            setSummary(e.target.value);
            if (errors.summary) setErrors((x) => ({ ...x, summary: undefined }));
          }}
          error={errors.summary}
          hint="Required, at least 10 characters. Posted as the final timeline entry."
        />
        <SummaryBox
          title="When you resolve it"
          rows={[
            { label: 'Status', value: `${INCIDENT_STATUS_LABELS[incident.status]} → Resolved` },
            { label: 'Duration', value: duration(lasted) },
            { label: 'Still firing alerts', value: 'Open a new incident' },
          ]}
        />
        <MutationError error={mutation.error} conflictTitle="Couldn’t resolve the incident" onReload={() => void reload()} reloading={reloading} />
      </form>
    </Dialog>
  );
}
