import { NextResponse } from 'next/server';
import { verifyEmail } from '@/lib/email/mailer';
import { getWebPush } from '@/lib/push/webpush';
import { createAdminClient } from '@/lib/supabase/admin';
import { getAuthenticatedAdmin } from '@/lib/supabase/adminAuth';
import { rateLimit } from '@/lib/rateLimit';

/**
 * Checks that email and push can be sent, without sending anything.
 * Lets the admin page flag broken credentials, including failures triggered
 * by passenger bookings that the admin would otherwise never hear about.
 */
export async function GET(req: Request) {
  const limited = rateLimit(req, 'notify-health');
  if (limited) return limited;

  const { unauthorizedResponse } = await getAuthenticatedAdmin();
  if (unauthorizedResponse) return unauthorizedResponse;

  const issues: string[] = [];

  try {
    getWebPush();
  } catch (err) {
    issues.push(`Push is not configured: ${err instanceof Error ? err.message : 'unknown error'}`);
  }

  try {
    const [email, subs] = await Promise.all([
      verifyEmail(),
      createAdminClient().from('push_subscriptions').select('id').limit(1),
    ]);
    if (email.error) issues.push(`Email is not working: ${email.error.message}`);
    if (subs.error) issues.push(`Could not load push subscriptions: ${subs.error.message}`);
  } catch (err) {
    issues.push(`Notification check failed: ${err instanceof Error ? err.message : 'unknown error'}`);
  }

  if (issues.length) console.error('[notify-health]', issues.join(' | '));
  return NextResponse.json({ issues });
}
