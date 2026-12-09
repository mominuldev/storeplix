// Known action labels for the audit log (39:16118); anything else is derived from the action key.
const actionLabels: Record<string, string> = {
  'admin.login': 'Signed in',
  'admin.login_failed': 'Sign-in failed',
  'admin.locked': 'Account locked',
  'admin.impersonation_started': 'Impersonated shop',
  'admin.impersonation_ended': 'Impersonation ended',
  'admin.ip_blocked': 'Blocked by IP allowlist',
  'tenant.suspended': 'Suspended shop',
  'tenant.reactivated': 'Reactivated shop',
  'billing.manual_payment': 'Marked invoice paid',
  'billing.invoice_voided': 'Voided invoice',
  'billing.invoice_resent': 'Resent invoice',
  'subscription.extended': 'Extended subscription',
  'subscription.plan_comped': 'Changed plan',
  'subscription.change_scheduled': 'Scheduled plan change',
  // PHASE-9D §4 / P9D-25 / P9D-26
  'security_finding.updated': 'Updated pentest finding',
  'security_finding.imported': 'Imported pentest finding',
  'audit_chain.verification_started': 'Started chain check',
  'audit_chain.verified': 'Verified audit chain',
  'audit_chain.verification_failed': 'Audit chain check failed',
  'audit_logs.exported': 'Exported audit log',
};

/** `billing.invoice_voided` → "Voided invoice" (known) or "Billing · invoice voided". */
export function actionLabel(action: string): string {
  if (actionLabels[action]) return actionLabels[action];
  const [scope, ...rest] = action.split('.');
  const what = rest.join(' ').replace(/_/g, ' ');
  return what ? `${scope!.charAt(0).toUpperCase()}${scope!.slice(1).replace(/_/g, ' ')} · ${what}` : action;
}
