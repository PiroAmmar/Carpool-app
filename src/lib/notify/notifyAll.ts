import { createAdminClient } from '@/lib/supabase/admin';
import { getWebPush } from '@/lib/push/webpush';
import { sendEmail } from '@/lib/email/mailer';

interface PushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
}

interface SubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

// 'high' lets Android wake a dozing phone; the default ('normal') may be held
// until the device is next used. Alerts older than a day are no longer useful.
const PUSH_OPTIONS = { urgency: 'high', TTL: 24 * 60 * 60 } as const;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Push to every device registered to these users. Never throws. */
async function pushToUsers(userIds: string[], payload: PushPayload) {
  const supabase = createAdminClient();
  const { data, error } = await supabase
    .from('push_subscriptions')
    .select('id, endpoint, p256dh, auth')
    .in('user_id', userIds);

  if (error) {
    console.error('[notify] could not load push subscriptions:', error.message);
    return { pushed: 0, issues: [`Could not load push subscriptions: ${error.message}`] };
  }

  const subs = (data ?? []) as SubscriptionRow[];
  if (!subs.length) return { pushed: 0, issues: [] };

  let webpush: ReturnType<typeof getWebPush>;
  try {
    webpush = getWebPush();
  } catch (err) {
    console.error('[notify] push not configured:', errorMessage(err));
    return { pushed: 0, issues: [`Push is not configured: ${errorMessage(err)}`] };
  }

  const serialized = JSON.stringify(payload);
  const results = await Promise.allSettled(
    subs.map((sub) =>
      webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        serialized,
        PUSH_OPTIONS
      )
    )
  );

  const goneIds: string[] = [];
  const issues: string[] = [];
  let pushed = 0;

  results.forEach((res, i) => {
    if (res.status === 'fulfilled') {
      pushed++;
      return;
    }
    const statusCode = res.reason instanceof webpush.WebPushError ? res.reason.statusCode : undefined;
    console.error(`[notify] push failed for sub ${subs[i].id} (${statusCode ?? 'no status'}):`, errorMessage(res.reason));

    // Only 404/410 mean the subscription is gone for good. Anything else
    // (timeouts, 429, 5xx) may be temporary, so the device stays registered.
    if (statusCode === 404 || statusCode === 410) goneIds.push(subs[i].id);
    else issues.push(`Push failed: ${statusCode ? `push service returned ${statusCode}` : errorMessage(res.reason)}`);
  });

  if (goneIds.length) {
    const { error: deleteError } = await supabase.from('push_subscriptions').delete().in('id', goneIds);
    if (deleteError) console.error('[notify] could not remove expired subscriptions:', deleteError.message);
  }

  return { pushed, issues: [...new Set(issues)] };
}

interface NotifyUserParams {
  userId: string;
  userEmail: string;
  title: string;
  body: string;
  url?: string;
  tag?: string;
  emailSubject: string;
  emailHtml: string;
}

/**
 * Single-recipient version, sent by push and email together. The push service
 * accepting a message doesn't mean the phone displayed it (notifications can be
 * blocked at OS level), so email is not conditional on push failing.
 */
export async function notifyUser(params: NotifyUserParams) {
  const { userId, userEmail, title, body, url = '/dashboard', tag, emailSubject, emailHtml } = params;

  const [push, email] = await Promise.all([
    pushToUsers([userId], { title, body, url, tag }),
    sendEmail({ to: userEmail, subject: emailSubject, html: emailHtml }),
  ]);

  const issues = [...push.issues];
  if (email.error) {
    console.error(`[notify] email failed for user ${userId}:`, email.error.message);
    issues.push(`Email failed: ${email.error.message}`);
  }

  return { pushed: push.pushed > 0, emailed: !email.error, issues };
}

interface NotifyAllParams {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  emailSubject: string;
  emailHtml: string;
  /** Restrict to specific user ids. Omit to notify every passenger. */
  userIds?: string[];
}

/** Broadcast to passengers by push and BCC email together (see notifyUser). */
export async function notifyAll(params: NotifyAllParams) {
  const { title, body, url = '/dashboard', tag, emailSubject, emailHtml, userIds } = params;
  const supabase = createAdminClient();

  let userQuery = supabase.from('users').select('id, email').eq('role', 'passenger');
  if (userIds?.length) userQuery = userQuery.in('id', userIds);
  const { data: users, error: usersError } = await userQuery;

  if (usersError) {
    console.error('[notify] could not load passengers:', usersError.message);
    return { pushed: 0, emailed: 0, issues: [`Could not load passengers: ${usersError.message}`] };
  }
  if (!users?.length) return { pushed: 0, emailed: 0, issues: [] };

  const bcc = [...new Set(users.map((u) => u.email).filter(Boolean))];
  const [push, email] = await Promise.all([
    pushToUsers(users.map((u) => u.id), { title, body, url, tag }),
    bcc.length ? sendEmail({ bcc, subject: emailSubject, html: emailHtml }) : { error: null },
  ]);

  const issues = [...push.issues];
  if (email.error) {
    console.error('[notify] broadcast email failed:', email.error.message);
    issues.push(`Email failed: ${email.error.message}`);
  }

  return { pushed: push.pushed, emailed: email.error ? 0 : bcc.length, issues };
}
