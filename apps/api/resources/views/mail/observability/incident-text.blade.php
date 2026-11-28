{{-- Plain text (text/plain): values are not HTML-escaped on purpose; nothing here is rendered as HTML. --}}
{!! $reference !!} {!! $event === 'resolved' ? 'was resolved' : 'was opened' !!}: {!! $title !!}

Severity: {!! $severity !!}
Status: {!! $status !!}
Affected: {!! implode(', ', $components) !!}
{!! $event === 'resolved' ? 'Resolved by' : 'Opened by' !!}: {!! $openedBy !!}

{!! $body !!}

Open the incident: {!! $url !!}
