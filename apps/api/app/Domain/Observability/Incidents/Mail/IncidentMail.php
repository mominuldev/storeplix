<?php

declare(strict_types=1);

namespace App\Domain\Observability\Incidents\Mail;

use Illuminate\Bus\Queueable;
use Illuminate\Contracts\Queue\ShouldQueue;
use Illuminate\Mail\Mailable;
use Illuminate\Mail\Mailables\Address;
use Illuminate\Mail\Mailables\Content;
use Illuminate\Mail\Mailables\Envelope;

/**
 * PHASE-9A P9A-31: plain-text on-call mail — an incident was opened (manual or alert) or resolved. Values are plain
 * strings computed when queued (no reads in the worker); queue `notifications`.
 */
final class IncidentMail extends Mailable implements ShouldQueue
{
    use Queueable;

    public const OPENED = 'opened';

    public const RESOLVED = 'resolved';

    /** @param list<string> $components */
    public function __construct(
        public readonly string $event,
        public readonly string $reference,
        public readonly string $title,
        public readonly string $severity,
        public readonly string $status,
        public readonly array $components,
        public readonly string $openedBy,
        public readonly string $body,
        public readonly string $url,
    ) {
        $this->onQueue('notifications');
    }

    public function envelope(): Envelope
    {
        $verb = $this->event === self::RESOLVED ? 'Resolved' : 'Opened';

        return new Envelope(
            from: new Address('alerts@'.config('storeplix.platform_domain'), 'Store Plix alerts'),
            subject: "[{$this->reference}] {$verb}: {$this->title}",
            tags: ['incident'],
        );
    }

    public function content(): Content
    {
        return new Content(text: 'mail.observability.incident-text', with: [
            'event' => $this->event,
            'reference' => $this->reference,
            'title' => $this->title,
            'severity' => $this->severity,
            'status' => $this->status,
            'components' => $this->components,
            'openedBy' => $this->openedBy,
            'body' => $this->body,
            'url' => $this->url,
        ]);
    }
}
