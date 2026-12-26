import { NextResponse } from 'next/server';
import { sendEmail, ADMIN_EMAIL } from '@/lib/email/mailer';
import { newBookingEmail } from '@/lib/email/templates';
import { formatNotificationDate, formatNotificationTime } from '@/lib/formatNotification';
import { notifyUser } from '@/lib/notify/notifyAll';
import { createAdminClient } from '@/lib/supabase/admin';
import { getAuthenticatedUser } from '@/lib/supabase/serverAuth';
import { rateLimit } from '@/lib/rateLimit';

export async function POST(req: Request) {
  try {
    const limited = rateLimit(req, 'notify-booking');
    if (limited) return limited;

    // Triggered by a passenger right after they book — any signed-in user
    // may call this (not admin-only), just must be authenticated.
    const { unauthorizedResponse } = await getAuthenticatedUser();
    if (unauthorizedResponse) return unauthorizedResponse;

    const body = await req.json();
    const { passengerName, passengerEmail, pickupLocation, dropoffLocation, freeByTime, seatNumber, tripDate, tripTime } = body;

    const locationLine = pickupLocation
      ? pickupLocation
      : dropoffLocation
        ? `Dropoff: ${dropoffLocation} (free by ${freeByTime || 'TBD'})`
        : null;

    if (!passengerName || !passengerEmail || !locationLine || !seatNumber || !tripDate) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 });
    }

    const formattedDate = formatNotificationDate(tripDate);
    const formattedTime = formatNotificationTime(tripTime) || 'TBD';

    const { subject, html } = newBookingEmail({
      passengerName,
      passengerEmail,
      pickupLocation: locationLine,
      seatNumber,
      tripDate: formattedDate,
      tripTime: formattedTime,
    });

    // Push and email the admin — same pattern as passenger notifications.
    const supabase = createAdminClient();
    const { data: admin } = await supabase
      .from('users')
      .select('id, email')
      .eq('email', ADMIN_EMAIL)
      .maybeSingle();

    if (admin?.id) {
      // `issues` holds raw SMTP/DB errors: logged by notifyUser, not for passengers.
      const { pushed, emailed } = await notifyUser({
        userId: admin.id,
        userEmail: admin.email || ADMIN_EMAIL,
        title: 'New seat request',
        body: `${passengerName} — seat ${seatNumber} — ${locationLine}`,
        url: '/admin',
        tag: 'new-booking',
        emailSubject: subject,
        emailHtml: html,
      });
      if (!pushed && !emailed) {
        console.error('[notify/booking] admin received nothing — push and email both failed');
        return NextResponse.json({ ok: false, pushed, emailed }, { status: 502 });
      }
      return NextResponse.json({ ok: true, pushed, emailed });
    }

    // No admin row found — fall back to the static admin inbox.
    const { error } = await sendEmail({ to: ADMIN_EMAIL, subject, html });

    if (error) {
      console.error('[notify/booking] smtp error:', error.message);
      return NextResponse.json({ error: error.message }, { status: 502 });
    }

    return NextResponse.json({ ok: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error('[notify/booking] failed:', msg);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

