import { Button, buttonVariants } from '@storeplix/ui';
import { ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { isAbsoluteUrl } from './format';

// "Read the runbook" (2158:11519, states 2157:12410 / 2157:12418). An absolute URL opens in a new tab; a repository
// path (the default `docs/deployment/BACKUP-RESTORE.md`) has nothing to open in the browser, so the button reveals it.
export function RunbookButton({ url, size = 'md', label = 'Read the runbook' }: { url: string; size?: 'sm' | 'md'; label?: string }) {
  const [shown, setShown] = useState(false);
  if (isAbsoluteUrl(url)) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className={buttonVariants({ variant: 'secondary', size })}>
        {label}
        <ExternalLink aria-hidden className="size-3.5" />
      </a>
    );
  }
  return (
    <span className="flex flex-wrap items-center justify-center gap-2">
      <Button variant="secondary" size={size} aria-expanded={shown} onClick={() => setShown((v) => !v)}>
        {label}
      </Button>
      {shown && (
        <code className="rounded-md bg-surface-subtle px-2 py-1 text-caption text-text-primary" data-testid="runbook-path">
          {url}
        </code>
      )}
    </span>
  );
}
