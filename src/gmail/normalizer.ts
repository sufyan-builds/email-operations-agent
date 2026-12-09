/**
 * Strict validation and normalization of raw Gmail provider responses into the
 * internal `NormalizedGmailMessage` (extending `Email`) representation.
 *
 * Security & correctness guarantees:
 *  - Validates every raw provider response with Zod before reading fields.
 *  - Preserves stable Gmail message `id` strictly separate from `threadId`.
 *  - Converts HTML parts to plain text (strips `<script>`, `<style>`, tags, comments);
 *    raw HTML is never retained.
 *  - Extracts attachment metadata only (filename, mimeType, size, attachmentId);
 *    never downloads or decodes attachment contents.
 *  - Bounds body length to `maxBodyChars` before passing to AI/triage.
 *  - Retains only a safe allowlist of operational headers (never Authorization/Cookie).
 *  - Handles missing optional fields and invalid timestamps safely without crashing.
 */
import { z } from 'zod';
import { maskEmailAddress, redactSensitiveText } from '../persistence/redact';
import { GmailProviderError } from './errors';
import type {
  GmailAttachmentMetadata,
  GmailMailboxMetadata,
  GmailMessagePage,
  GmailProviderMode,
  NormalizedGmailMessage,
  NormalizedGmailThread,
  RawGmailMessage,
  RawGmailMessageBody,
  RawGmailMessagePart,
} from './types';

export const DEFAULT_MAX_NORMALIZED_BODY_CHARS = 4_000;

const SAFE_HEADER_ALLOWLIST = new Set([
  'from',
  'to',
  'cc',
  'subject',
  'date',
  'message-id',
  'reply-to',
  'in-reply-to',
  'auto-submitted',
  'list-unsubscribe',
  'precedence',
]);

const RawHeaderSchema = z.object({
  name: z.string(),
  value: z.string(),
});

const RawBodySchema = z.object({
  size: z.number().finite().min(0).optional(),
  data: z.string().optional(),
  encoding: z.enum(['base64url', 'utf8']).optional(),
  attachmentId: z.string().optional(),
});

const RawPartSchema: z.ZodType<RawGmailMessagePart> = z.lazy(() =>
  z.object({
    partId: z.string().optional(),
    mimeType: z.string().optional(),
    filename: z.string().optional(),
    headers: z.array(RawHeaderSchema).optional(),
    body: RawBodySchema.optional(),
    parts: z.array(RawPartSchema).optional(),
  }),
);

export const RawGmailMessageRefSchema = z.object({
  id: z.string().trim().min(1),
  threadId: z.string().trim().min(1),
});

export const RawGmailListMessagesResponseSchema = z.object({
  messages: z.array(RawGmailMessageRefSchema).optional(),
  nextPageToken: z.string().optional(),
  resultSizeEstimate: z.number().finite().min(0).optional(),
});

export const RawGmailMessageSchema = z.object({
  id: z.string().trim().min(1),
  threadId: z.string().trim().min(1),
  labelIds: z.array(z.string()).optional(),
  snippet: z.string().optional(),
  internalDate: z.union([z.string(), z.number()]).optional(),
  sizeEstimate: z.number().finite().min(0).optional(),
  payload: RawPartSchema.optional(),
});

export const RawGmailThreadSchema = z.object({
  id: z.string().trim().min(1),
  messages: z.array(RawGmailMessageSchema).optional(),
});

export const RawGmailMailboxMetadataSchema = z.object({
  emailAddress: z.string().trim().min(1),
  messagesTotal: z.number().finite().min(0).optional(),
  threadsTotal: z.number().finite().min(0).optional(),
  historyId: z.string().optional(),
});

function formatZodIssues(err: z.ZodError): string {
  return err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
}

export function validateListMessagesResponse(raw: unknown, providerName: string): GmailMessagePage {
  const parsed = RawGmailListMessagesResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName,
      message: `Malformed listMessages response: ${formatZodIssues(parsed.error)}`,
    });
  }
  const messages = parsed.data.messages ?? [];
  const nextToken = parsed.data.nextPageToken?.trim() || null;
  return {
    messages,
    nextPageToken: nextToken,
    resultSizeEstimate: parsed.data.resultSizeEstimate ?? messages.length,
  };
}

export function validateRawMessage(raw: unknown, providerName: string): RawGmailMessage {
  const parsed = RawGmailMessageSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName,
      message: `Malformed getMessage response: ${formatZodIssues(parsed.error)}`,
    });
  }
  return parsed.data;
}

export function validateMailboxMetadata(
  raw: unknown,
  providerName: string,
  mode: GmailProviderMode,
): GmailMailboxMetadata {
  const parsed = RawGmailMailboxMetadataSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName,
      message: `Malformed getMailboxMetadata response: ${formatZodIssues(parsed.error)}`,
    });
  }
  return {
    mailboxLabel: maskEmailAddress(parsed.data.emailAddress),
    messagesTotal: parsed.data.messagesTotal ?? 0,
    threadsTotal: parsed.data.threadsTotal ?? 0,
    historyId: parsed.data.historyId?.trim() || null,
    mode,
    providerName,
    readOnly: true,
  };
}

/**
 * Converts untrusted HTML email content to bounded plain text.
 * Strips scripts, styles, head elements, HTML comments, and all markup tags.
 */
export function htmlToPlainText(html: string): string {
  let out = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|head|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number(dec);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
    });

  return out
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function decodeBodyData(body: RawGmailMessageBody | undefined): string {
  if (!body?.data) return '';
  if (body.encoding === 'base64url') {
    try {
      const normalized = body.data.replace(/-/g, '+').replace(/_/g, '/');
      return Buffer.from(normalized, 'base64').toString('utf8');
    } catch {
      return '';
    }
  }
  return body.data;
}

/** Strips dangerous null/C0 control bytes while preserving newlines and tabs for triage/injection checks. */
function stripUnsafeControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
}

function splitRecipientList(rawValue: string | undefined): string[] {
  if (!rawValue) return [];
  return rawValue
    .split(',')
    .map((entry) => stripUnsafeControlChars(entry).trim())
    .filter((entry) => entry.length > 0)
    .slice(0, 25);
}

function parseTimestamp(internalDate: string | number | undefined, dateHeader: string | undefined): {
  iso: string | null;
  warning?: string;
} {
  if (internalDate !== undefined && internalDate !== null && String(internalDate).trim() !== '') {
    const rawStr = String(internalDate).trim();
    if (/^\d{10,16}$/.test(rawStr)) {
      const ms = Number(rawStr);
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 2100) {
        return { iso: d.toISOString() };
      }
    }
    return { iso: null, warning: `Invalid internalDate ignored (${redactSensitiveText(rawStr, 40)}).` };
  }

  if (dateHeader && dateHeader.trim().length > 0) {
    const d = new Date(dateHeader.trim());
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 1970 && d.getUTCFullYear() <= 2100) {
      return { iso: d.toISOString() };
    }
    return { iso: null, warning: 'Invalid Date header ignored.' };
  }

  return { iso: null };
}

interface ExtractedMimeContent {
  plainParts: string[];
  htmlParts: string[];
  attachments: GmailAttachmentMetadata[];
}

function walkParts(part: RawGmailMessagePart | undefined, acc: ExtractedMimeContent, depth = 0): void {
  if (!part || depth > 8) return;

  const mimeType = (part.mimeType ?? '').toLowerCase();
  const filename = part.filename?.trim();

  // Record attachment metadata only — never read or decode attachment content bytes.
  if (filename || part.body?.attachmentId) {
    acc.attachments.push({
      filename: redactSensitiveText(filename || 'unnamed-attachment', 120),
      mimeType: mimeType || 'application/octet-stream',
      size: typeof part.body?.size === 'number' && Number.isFinite(part.body.size) ? Math.max(0, Math.floor(part.body.size)) : 0,
      ...(part.body?.attachmentId ? { attachmentId: part.body.attachmentId } : {}),
    });
    return;
  }

  if (mimeType === 'text/plain') {
    const text = decodeBodyData(part.body);
    if (text.trim()) acc.plainParts.push(text);
  } else if (mimeType === 'text/html') {
    const html = decodeBodyData(part.body);
    if (html.trim()) acc.htmlParts.push(html);
  } else if (!mimeType && part.body?.data && (!part.parts || part.parts.length === 0)) {
    const text = decodeBodyData(part.body);
    if (text.trim()) acc.plainParts.push(text);
  }

  if (Array.isArray(part.parts)) {
    for (const child of part.parts) {
      walkParts(child, acc, depth + 1);
    }
  }
}

export interface NormalizeMessageOptions {
  maxBodyChars?: number;
}

/**
 * Normalizes a validated `RawGmailMessage` into a safe `NormalizedGmailMessage`.
 */
export function normalizeGmailMessage(
  raw: RawGmailMessage,
  options: NormalizeMessageOptions = {},
): NormalizedGmailMessage {
  const maxBodyChars =
    typeof options.maxBodyChars === 'number' && Number.isFinite(options.maxBodyChars) && options.maxBodyChars > 0
      ? Math.floor(options.maxBodyChars)
      : DEFAULT_MAX_NORMALIZED_BODY_CHARS;

  const warnings: string[] = [];

  // Extract safe operational headers (case-insensitive, allowlisted).
  const headers: Record<string, string> = {};
  for (const h of raw.payload?.headers ?? []) {
    const key = h.name.trim().toLowerCase();
    if (!SAFE_HEADER_ALLOWLIST.has(key)) continue;
    if (!(key in headers)) {
      headers[key] = stripUnsafeControlChars(h.value).trim();
    }
  }

  const from = headers.from || 'unknown-sender@invalid.local';
  if (!headers.from) warnings.push('Missing From header; defaulted to placeholder.');

  const subject = headers.subject || '(no subject)';
  if (!headers.subject) warnings.push('Missing Subject header; defaulted to "(no subject)".');

  const to = splitRecipientList(headers.to);
  const cc = splitRecipientList(headers.cc);

  const ts = parseTimestamp(raw.internalDate, headers.date);
  if (ts.warning) warnings.push(ts.warning);

  // Extract body (prefer plain text; convert HTML to plain text; fallback to snippet) and attachment metadata only.
  const extracted: ExtractedMimeContent = { plainParts: [], htmlParts: [], attachments: [] };
  walkParts(raw.payload, extracted);

  let rawBodyText = '';
  let bodyFormat: NormalizedGmailMessage['bodyFormat'] = 'empty';
  if (extracted.plainParts.length > 0) {
    rawBodyText = stripUnsafeControlChars(extracted.plainParts.join('\n\n')).trim();
    bodyFormat = 'plain';
  } else if (extracted.htmlParts.length > 0) {
    rawBodyText = stripUnsafeControlChars(htmlToPlainText(extracted.htmlParts.join('\n'))).trim();
    bodyFormat = 'html_converted';
  } else if (raw.snippet && raw.snippet.trim().length > 0) {
    rawBodyText = stripUnsafeControlChars(raw.snippet).trim();
    bodyFormat = 'snippet';
  } else {
    warnings.push('Message body and snippet were both empty.');
  }

  const bodyTruncated = rawBodyText.length > maxBodyChars;
  const body = bodyTruncated ? rawBodyText.slice(0, maxBodyChars) : rawBodyText;
  if (bodyTruncated) {
    warnings.push(`Body truncated from ${rawBodyText.length} to ${maxBodyChars} characters.`);
  }

  const labels = Array.from(new Set((raw.labelIds ?? []).map((l) => l.trim()).filter(Boolean)));
  const isUnread = labels.includes('UNREAD');

  return {
    source: 'gmail',
    id: raw.id,
    threadId: raw.threadId,
    from,
    to,
    cc,
    subject,
    body,
    receivedAt: ts.iso,
    labels,
    isUnread,
    attachments: extracted.attachments,
    headers,
    bodyTruncated,
    bodyFormat,
    normalizationWarnings: warnings,
  };
}

export function validateAndNormalizeThread(
  raw: unknown,
  providerName: string,
  options: NormalizeMessageOptions = {},
): NormalizedGmailThread {
  const parsed = RawGmailThreadSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GmailProviderError({
      code: 'INVALID_RESPONSE',
      providerName,
      message: `Malformed getThread response: ${formatZodIssues(parsed.error)}`,
    });
  }
  const messages = (parsed.data.messages ?? []).map((msg) => normalizeGmailMessage(msg, options));
  return {
    threadId: parsed.data.id,
    messageCount: messages.length,
    messages,
  };
}
