'use client';

import { startPolling } from '@/lib/poll';
import { useState, useMemo, useEffect, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { createClient } from '@/lib/supabase/client';
import { AdminApprovalModal } from '@/components/AdminApprovalModal';
import { TripSchedulerModal } from '@/components/TripSchedulerModal';
import { RoutePresetModal } from '@/components/RoutePresetModal';
import { PassengerDetailsModal } from '@/components/PassengerDetailsModal';
import { PaymentMethodModal, type PaymentMethod } from '@/components/PaymentMethodModal';
import { LocationBadge } from '@/components/LocationBadge';
import { PullToRefresh } from '@/components/PullToRefresh';
import { categoryOf } from '@/lib/tripCategory';
import { fareFor } from '@/lib/payments';
import type { Trip, Booking, Route } from '@/types';
import type { ApprovalSubmission } from '@/types';

interface UserRecord {
  id: string;
  email: string;
  full_name: string | null;
  phone: string | null;
  whatsapp: string | null;
  role: string;
  custom_rate: number | null;
  is_blacklisted?: boolean;
  blacklisted_at?: string | null;
  created_at: string;
}

interface AdminClientProps {
  initialTrips: Trip[];
  initialBookings: Booking[];
  initialRoutes: Route[];
  initialUsers: UserRecord[];
  initialRate: number | null;
  currentUserId: string;
}

type Tab = 'bookings' | 'trips' | 'presets' | 'passengers' | 'payments' | 'settings';

type TripStatusFilterType = 'all' | 'scheduled' | 'completed' | 'cancelled' | 'closed';

const SITE_URL = 'ammar-carpool.vercel.app';

function formatDateOrdinal(dateStr: string): string {
  const d = new Date(`${dateStr}T00:00:00`);
  if (isNaN(d.getTime())) return dateStr;
  const day = d.getDate();
  const suffix = day % 10 === 1 && day !== 11 ? 'st'
    : day % 10 === 2 && day !== 12 ? 'nd'
      : day % 10 === 3 && day !== 13 ? 'rd'
        : 'th';
  const month = d.toLocaleString('en-US', { month: 'long' });
  return `${day}${suffix} ${month} ${d.getFullYear()}`;
}

function buildWhatsAppShareMessage(
  trip: Trip,
  route: Route | undefined,
  availableSeats: number,
  classSlot: string
): string {
  const routeLine = route ? route.stops.join(' -> ') : 'Route TBD';
  const routeName = (route?.name || 'TBD').replace(/→/g, '->');
  const dateLine = formatDateOrdinal(trip.trip_date);

  if (categoryOf(trip.direction) === 'campus_to_home') {
    return [
      `Return Seats available (${availableSeats})`,
      `Leaving by ${formatTime12h(trip.trip_time)}`,
      `*Route: ${routeName}*`,
      routeLine,
      `${SITE_URL} for ride booking & details`,
    ].join('\n');
  }

  return [
    `Car Seats available (${availableSeats}) for ${dateLine}`,
    `Class in ${classSlot || 'TBD'} slot`,
    `*Route: ${routeName}*`,
    routeLine,
    `${SITE_URL} for ride booking & details`,
  ].join('\n');
}

function formatDirection(dir?: string | null): string {
  if (!dir) return '';
  return dir.replace(/->/g, '→');
}

function formatTime12h(timeStr?: string | null): string {
  if (!timeStr) return 'TBD';
  try {
    const parts = timeStr.split(':');
    const hour = parseInt(parts[0], 10);
    const minute = parseInt(parts[1] || '0', 10);
    if (isNaN(hour)) return timeStr;
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const hour12 = hour % 12 || 12;
    const minutePad = minute.toString().padStart(2, '0');
    return `${hour12}:${minutePad} ${ampm}`;
  } catch {
    return timeStr;
  }
}

function formatRequestedAt(createdAt?: string | null): string {
  if (!createdAt) return '';
  try {
    const d = new Date(createdAt);
    if (isNaN(d.getTime())) return '';
    const diffMs = Date.now() - d.getTime();
    const diffMin = Math.floor(diffMs / 60000);
    if (diffMin < 1) return 'just now';
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return d.toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '';
  }
}

interface TripFilterToggleProps {
  scheduledCount: number;
  completedCount: number;
  closedCount: number;
  totalCount: number;
  currentFilter: TripStatusFilterType;
  onSelectFilter: (filter: TripStatusFilterType) => void;
}

function sortTripsCustom(tripsList: Trip[]): Trip[] {
  return [...tripsList].sort((a, b) => {
    // 1. Status grouping: scheduled first (0), completed second (1), others last
    const statusOrder: Record<string, number> = {
      scheduled: 0,
      completed: 1,
      cancelled: 2,
      closed: 3,
    };
    const orderA = statusOrder[a.status] ?? 99;
    const orderB = statusOrder[b.status] ?? 99;
    if (orderA !== orderB) {
      return orderA - orderB;
    }

    // 2. Date: soonest / earliest upcoming dates first (ASC: e.g. Aug 2 above Aug 19)
    if (a.trip_date !== b.trip_date) {
      return a.trip_date.localeCompare(b.trip_date);
    }

    // 3. Time on same day: earlier times first (ASC: e.g. 07:00 before 14:00)
    return (a.trip_time || '').localeCompare(b.trip_time || '');
  });
}

function TripFilterToggle({
  scheduledCount,
  completedCount,
  closedCount,
  currentFilter,
  onSelectFilter,
}: TripFilterToggleProps) {
  // 'all' shows Scheduled at top, Completed below it, and excludes closed/cancelled
  const options: { id: TripStatusFilterType; label: string }[] = [
    { id: 'all', label: `All (${scheduledCount + completedCount})` },
    { id: 'scheduled', label: `Scheduled (${scheduledCount})` },
    { id: 'completed', label: `Completed (${completedCount})` },
    { id: 'closed', label: `Closed (${closedCount})` },
  ];

  return (
    <div className="flex items-center gap-1 bg-asphalt/60 p-0.5 rounded-lg border border-chrome/10 overflow-x-auto max-w-full custom-scrollbar">
      {options.map((filter) => (
        <button
          key={filter.id}
          onClick={() => onSelectFilter(filter.id)}
          className={`px-2 py-0.5 rounded text-[10px] font-mono transition-colors flex-shrink-0 whitespace-nowrap ${currentFilter === filter.id
            ? 'bg-accent-red/20 text-accent-red font-bold'
            : 'text-warmwhite/40 hover:text-warmwhite/70'
            }`}
        >
          {filter.label}
        </button>
      ))}
    </div>
  );
}

export function AdminClient({
  initialTrips,
  initialBookings,
  initialRoutes,
  initialUsers,
  initialRate,
}: AdminClientProps) {
  const [activeTab, setActiveTab] = useState<Tab>('bookings');
  const [trips, setTrips] = useState<Trip[]>(initialTrips);
  const [bookings, setBookings] = useState<Booking[]>(initialBookings);
  const [routes, setRoutes] = useState<Route[]>(initialRoutes);
  const [users, setUsers] = useState<UserRecord[]>(initialUsers);
  const [globalRate, setGlobalRate] = useState<number | null>(initialRate);

  const [selectedTripId, setSelectedTripId] = useState<string>(
    trips.length > 0 ? trips[0].id : ''
  );
  const [tripStatusFilter, setTripStatusFilter] = useState<TripStatusFilterType>('all');
  const [detailsUser, setDetailsUser] = useState<UserRecord | null>(null);
  const [tripSearchQuery, setTripSearchQuery] = useState('');
  const [passengerSearchQuery, setPassengerSearchQuery] = useState('');
  const [paymentsFromDate, setPaymentsFromDate] = useState<string>('');
  const [paymentsToDate, setPaymentsToDate] = useState<string>('');

  // Cap per-group render count once trip volume grows — dropdown stays scannable
  // instead of dumping 100+ <option> rows in at once. Search bypasses the cap.
  const TRIP_GROUP_CAP = 25;

  const matchesTripSearch = (t: Trip, q: string) => {
    if (!q) return true;
    const hay = `${t.trip_date} ${t.trip_time} ${t.direction ?? ''}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  };

  const searchedTrips = useMemo(
    () => trips.filter((t) => matchesTripSearch(t, tripSearchQuery)),
    [trips, tripSearchQuery]
  );

  const filteredPassengers = useMemo(() => {
    const q = passengerSearchQuery.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => (u.full_name || u.email.split('@')[0]).toLowerCase().includes(q));
  }, [users, passengerSearchQuery]);

  const scheduledTrips = useMemo(
    () => sortTripsCustom(searchedTrips.filter((t) => t.status === 'scheduled')),
    [searchedTrips]
  );
  const completedTrips = useMemo(
    () => sortTripsCustom(searchedTrips.filter((t) => t.status === 'completed')),
    [searchedTrips]
  );
  const closedTrips = useMemo(
    () => sortTripsCustom(searchedTrips.filter((t) => t.status === 'closed')),
    [searchedTrips]
  );

  const cap = (arr: Trip[]) => (tripSearchQuery ? arr : arr.slice(0, TRIP_GROUP_CAP));
  const overflow = (arr: Trip[]) => (tripSearchQuery ? 0 : Math.max(0, arr.length - TRIP_GROUP_CAP));

  const filteredTripsForDropdown = useMemo(() => {
    let filtered: Trip[];
    if (tripStatusFilter === 'all') {
      // Exclude cancelled and closed; scheduled first, completed below them
      filtered = [...scheduledTrips, ...completedTrips];
    } else if (tripStatusFilter === 'scheduled') {
      filtered = scheduledTrips;
    } else if (tripStatusFilter === 'completed') {
      filtered = completedTrips;
    } else if (tripStatusFilter === 'closed') {
      filtered = closedTrips;
    } else {
      filtered = searchedTrips.filter((t) => t.status === tripStatusFilter);
    }
    return sortTripsCustom(filtered);
  }, [scheduledTrips, completedTrips, closedTrips, searchedTrips, tripStatusFilter]);

  // Keep selectedTripId valid when status filter changes
  if (filteredTripsForDropdown.length > 0 && !filteredTripsForDropdown.some((t) => t.id === selectedTripId)) {
    setSelectedTripId(filteredTripsForDropdown[0].id);
  }

  // Modals state
  const [approvingBooking, setApprovingBooking] = useState<Booking | null>(null);
  const [paymentMethodModalRows, setPaymentMethodModalRows] = useState<
    { bookingId: string; passengerName: string; amount: number }[] | null
  >(null);
  const [isSchedulerOpen, setIsSchedulerOpen] = useState(false);
  const [presetModalState, setPresetModalState] = useState<{ isOpen: boolean; preset: Route | null }>({
    isOpen: false,
    preset: null,
  });

  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [deliveryIssues, setDeliveryIssues] = useState<string[]>([]);
  const supabase = useMemo(() => createClient(), []);

  const activeTrip = useMemo(
    () => trips.find((t) => t.id === selectedTripId) || filteredTripsForDropdown[0] || trips[0] || null,
    [trips, selectedTripId, filteredTripsForDropdown]
  );

  const activeTripCategory = useMemo(() => categoryOf(activeTrip?.direction), [activeTrip]);

  const activeTripBookings = useMemo(() => {
    if (!activeTrip) return [];
    const statusRank = { approved: 0, pending: 1, rejected: 2 } as const;
    return bookings
      .filter((b) => b.trip_id === activeTrip.id)
      .sort((a, b) => {
        const rankDiff = (statusRank[a.status as keyof typeof statusRank] ?? 3) - (statusRank[b.status as keyof typeof statusRank] ?? 3);
        if (rankDiff !== 0) return rankDiff;
        return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
      });
  }, [bookings, activeTrip]);

  // FCFS queue position among pending requests only — earliest request = #1
  const pendingQueueRank = useMemo(() => {
    const rank = new Map<string, number>();
    activeTripBookings
      .filter((b) => b.status === 'pending')
      .forEach((b, i) => rank.set(b.id, i + 1));
    return rank;
  }, [activeTripBookings]);

  const paymentsTrips = useMemo(() => {
    return trips.filter((t) => {
      if (paymentsFromDate && t.trip_date < paymentsFromDate) return false;
      if (paymentsToDate && t.trip_date > paymentsToDate) return false;
      return true;
    });
  }, [trips, paymentsFromDate, paymentsToDate]);

  const paymentsTripIds = useMemo(() => new Set(paymentsTrips.map((t) => t.id)), [paymentsTrips]);

  const paymentStats = useMemo(() => {
    const tripById = new Map(trips.map((t) => [t.id, t]));
    const relevant = bookings.filter((b) => b.status === 'approved' && paymentsTripIds.has(b.trip_id));

    let paidAmount = 0, pendingAmount = 0, waivedAmount = 0;
    let paidCount = 0, pendingCount = 0, waivedCount = 0;
    let onlineAmount = 0, cashAmount = 0, onlineCount = 0, cashCount = 0;

    for (const b of relevant) {
      const amt = fareFor(b, tripById.get(b.trip_id), globalRate);
      if (b.payment_status === 'paid') {
        paidAmount += amt; paidCount++;
        if (b.payment_method === 'online') { onlineAmount += amt; onlineCount++; }
        else if (b.payment_method === 'cash') { cashAmount += amt; cashCount++; }
      }
      else if (b.payment_status === 'waived') { waivedAmount += amt; waivedCount++; }
      else { pendingAmount += amt; pendingCount++; }
    }

    const collectionRate = paidCount + pendingCount > 0
      ? Math.round((paidCount / (paidCount + pendingCount)) * 100)
      : 0;

    return {
      paidAmount, pendingAmount, waivedAmount, paidCount, pendingCount, waivedCount,
      onlineAmount, cashAmount, onlineCount, cashCount,
      collectionRate, relevant, tripById,
    };
  }, [bookings, trips, paymentsTripIds, globalRate]);

  const pendingPassengerRows = useMemo(() => {
    return paymentStats.relevant
      .filter((b) => b.payment_status === 'pending')
      .map((b) => {
        const trip = paymentStats.tripById.get(b.trip_id);
        const user = users.find((u) => u.id === b.user_id);
        return { booking: b, trip, user, amount: fareFor(b, trip, globalRate) };
      })
      .sort((a, b) => (a.booking.created_at < b.booking.created_at ? -1 : 1));
  }, [paymentStats, users, globalRate]);

  const routePresets = useMemo(
    () => routes.filter((r) => r.is_preset),
    [routes]
  );

  /* ── Realtime & Periodic Sync (Bookings, Trips, Users) ──────── */
  const fetchLatestData = useCallback(async () => {
    const [bRes, tRes, uRes] = await Promise.all([
      supabase.from('bookings').select('*').order('created_at', { ascending: false }),
      supabase.from('trips').select('*').order('trip_date', { ascending: false }),
      supabase.from('users').select('*').order('created_at', { ascending: false }),
    ]);
    if (bRes.data) setBookings(bRes.data as Booking[]);
    if (tRes.data) setTrips(tRes.data as Trip[]);
    if (uRes.data) setUsers(uRes.data as UserRecord[]);
  }, [supabase]);

  const refreshAll = useCallback(async () => {
    const [, rRes, sRes] = await Promise.all([
      fetchLatestData(),
      supabase.from('routes').select('*').order('created_at', { ascending: false }),
      supabase.from('settings').select('rate').eq('id', 1).maybeSingle(),
    ]);
    if (rRes.data) setRoutes(rRes.data as Route[]);
    if (sRes.data && sRes.data.rate !== undefined) setGlobalRate(sRes.data.rate);
  }, [supabase, fetchLatestData]);

  useEffect(() => {
    const stopPolling = startPolling(fetchLatestData);

    const channel = supabase
      .channel('admin-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'bookings' },
        (payload) => {
          if (payload.eventType === 'UPDATE') {
            const updatedB = payload.new as Booking;
            setBookings((prev) => {
              const exists = prev.some((b) => b.id === updatedB.id);
              // Update in place — never reorder, or rows jump under the admin's cursor mid-edit.
              if (exists) return prev.map((b) => (b.id === updatedB.id ? updatedB : b));
              return [updatedB, ...prev];
            });
          } else if (payload.eventType === 'INSERT') {
            const newB = payload.new as Booking;
            setBookings((prev) => {
              const filtered = prev.filter(
                (b) => b.id !== newB.id && !(b.user_id?.toLowerCase() === newB.user_id?.toLowerCase() && b.trip_id === newB.trip_id)
              );
              return [newB, ...filtered];
            });
          } else if (payload.eventType === 'DELETE') {
            const deletedId = (payload.old as Partial<Booking>).id;
            setBookings((prev) => prev.filter((b) => b.id !== deletedId));
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'trips' },
        (payload) => {
          if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            const updatedTrip = payload.new as Trip;
            setTrips((prev) => {
              const filtered = prev.filter((t) => t.id !== updatedTrip.id);
              return [updatedTrip, ...filtered];
            });
          } else if (payload.eventType === 'DELETE') {
            const deletedId = (payload.old as Partial<Trip>).id;
            setTrips((prev) => prev.filter((t) => t.id !== deletedId));
          }
        }
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'users' },
        (payload) => {
          if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
            const updatedUser = payload.new as UserRecord;
            setUsers((prev) => {
              const filtered = prev.filter((u) => u.id !== updatedUser.id);
              return [updatedUser, ...filtered];
            });
          }
        }
      )
      .subscribe();

    return () => {
      stopPolling();
      supabase.removeChannel(channel);
    };
  }, [supabase, fetchLatestData]);

  useEffect(() => {
    let mounted = true;
    fetch('/api/admin/notify-health')
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (mounted && json?.issues?.length) setDeliveryIssues(json.issues);
      })
      .catch((err) => console.error('[notify] health check failed:', err));
    return () => {
      mounted = false;
    };
  }, []);

  async function handleCopyShareMessage(trip: Trip) {
    const route = routes.find((r) => r.id === trip.route_id);
    const bookedCount = bookings.filter(
      (b) => b.trip_id === trip.id && b.status === 'approved'
    ).length;
    const availableSeats = Math.max(trip.seats_total - bookedCount, 0);

    let classSlot = '';
    if (categoryOf(trip.direction) !== 'campus_to_home') {
      const input = window.prompt('Class slot? (e.g. 9 AM)', '');
      if (input === null) return; // admin cancelled
      classSlot = input;
    }

    const message = buildWhatsAppShareMessage(trip, route, availableSeats, classSlot);

    try {
      await navigator.clipboard.writeText(message);
      showNotification('WhatsApp message copied to clipboard');
    } catch {
      showNotification('Failed to copy — clipboard access denied');
    }
  }

  // Notifications are sent after the action is saved, so failures are reported
  // in a banner that stays until dismissed rather than in the 3s toast.
  async function sendNotification(path: string, payload: Record<string, unknown>) {
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) setDeliveryIssues([json.error ?? `Notification failed (${res.status})`]);
      else if (json.issues?.length) setDeliveryIssues(json.issues);
    } catch (err) {
      console.error(`[notify] ${path} failed:`, err);
      setDeliveryIssues(['Notification failed: could not reach the server']);
    }
  }

  function showNotification(msg: string) {
    setStatusMessage(msg);
    setTimeout(() => setStatusMessage(null), 3000);
  }

  /* ── Booking Actions ───────────────────────────────────── */
  async function handleApproveConfirm(submission: ApprovalSubmission) {
    if (!approvingBooking) return;
    const targetId = approvingBooking.id;

    const updatePayload = submission.admin_message
      ? { status: 'approved' as const, admin_message: submission.admin_message }
      : { status: 'approved' as const, approved_time: submission.approved_time ?? null };

    setBookings((prev) =>
      prev.map((b) =>
        b.id === targetId ? { ...b, ...updatePayload } : b
      )
    );
    setApprovingBooking(null);

    const { error } = await supabase
      .from('bookings')
      .update(updatePayload)
      .eq('id', targetId);

    if (error) {
      console.error('[admin] approve failed:', error.message);
      showNotification(`Failed to approve: ${error.message}`);
    } else {
      showNotification('Booking approved successfully');
      notifyPassengerOfApproval(approvingBooking, submission);
    }
  }

  function getBookingRecipient(booking: Booking) {
    const passenger = users.find((u) => u.id === booking.user_id);
    const trip = trips.find((t) => t.id === booking.trip_id);
    if (!passenger?.email || !trip) return null;
    return {
      passenger,
      trip,
      passengerName: passenger.full_name || passenger.email.split('@')[0],
    };
  }

  // Fire-and-forget — approval already committed, email failure shouldn't block the UI.
  function notifyPassengerOfApproval(booking: Booking, submission: ApprovalSubmission) {
    const ctx = getBookingRecipient(booking);
    if (!ctx) return;

    void sendNotification('/api/notify/approval', {
      userId: ctx.passenger.id,
      passengerName: ctx.passengerName,
      passengerEmail: ctx.passenger.email,
      approvedTime: submission.approved_time ?? null,
      adminMessage: submission.admin_message ?? null,
      tripDate: ctx.trip.trip_date,
      pickupLocation: booking.pickup_location,
      dropoffLocation: booking.dropoff_location,
    });
  }

  // Fire-and-forget — rejection already committed, email failure shouldn't block the UI.
  function notifyPassengerOfRejection(booking: Booking) {
    const ctx = getBookingRecipient(booking);
    if (!ctx) return;

    void sendNotification('/api/notify/rejection', {
      userId: ctx.passenger.id,
      passengerName: ctx.passengerName,
      passengerEmail: ctx.passenger.email,
      tripDate: ctx.trip.trip_date,
      seatNumber: booking.seat_number,
    });
  }

  const PAYMENT_STATUS_CYCLE: Record<Booking['payment_status'], Booking['payment_status']> = {
    pending: 'paid',
    paid: 'waived',
    waived: 'pending',
  };

  function passengerNameFor(userId: string): string {
    const u = users.find((u) => u.id === userId);
    return u?.full_name || u?.email?.split('@')[0] || 'Unknown';
  }

  async function handleCyclePaymentStatus(bookingId: string) {
    const target = bookings.find((b) => b.id === bookingId);
    if (!target) return;
    const next = PAYMENT_STATUS_CYCLE[target.payment_status];

    // Transitioning into 'paid' needs a payment method — open modal instead of applying directly.
    if (next === 'paid') {
      const trip = trips.find((t) => t.id === target.trip_id);
      setPaymentMethodModalRows([
        { bookingId: target.id, passengerName: passengerNameFor(target.user_id), amount: fareFor(target, trip, globalRate) },
      ]);
      return;
    }

    setBookings((prev) =>
      prev.map((b) => (b.id === bookingId ? { ...b, payment_status: next } : b))
    );

    const { error } = await supabase
      .from('bookings')
      .update({ payment_status: next })
      .eq('id', bookingId);

    if (error) {
      console.error('[admin] payment status update failed:', error.message);
      showNotification(`Failed to update payment status: ${error.message}`);
      setBookings((prev) =>
        prev.map((b) => (b.id === bookingId ? { ...b, payment_status: target.payment_status } : b))
      );
    }
  }

  function handleMarkTripPaid(tripId: string) {
    const targets = bookings.filter(
      (b) => b.trip_id === tripId && b.status === 'approved' && b.payment_status === 'pending'
    );
    if (targets.length === 0) return;
    const trip = trips.find((t) => t.id === tripId);
    setPaymentMethodModalRows(
      targets.map((b) => ({
        bookingId: b.id,
        passengerName: passengerNameFor(b.user_id),
        amount: fareFor(b, trip, globalRate),
      }))
    );
  }

  async function handleConfirmPaymentMethods(methods: Record<string, PaymentMethod>) {
    const bookingIds = Object.keys(methods);
    if (bookingIds.length === 0) {
      setPaymentMethodModalRows(null);
      return;
    }

    const prevBookings = bookings;
    setBookings((prev) =>
      prev.map((b) =>
        bookingIds.includes(b.id)
          ? { ...b, payment_status: 'paid', payment_method: methods[b.id] }
          : b
      )
    );
    setPaymentMethodModalRows(null);

    // Method differs per booking, so update grouped by method rather than one shared payload.
    const byMethod: Record<PaymentMethod, string[]> = { cash: [], online: [] };
    bookingIds.forEach((id) => byMethod[methods[id]].push(id));

    const results = await Promise.all(
      (Object.entries(byMethod) as [PaymentMethod, string[]][])
        .filter(([, ids]) => ids.length > 0)
        .map(([method, ids]) =>
          supabase.from('bookings').update({ payment_status: 'paid', payment_method: method }).in('id', ids)
        )
    );

    const failed = results.find((r) => r.error);
    if (failed?.error) {
      console.error('[admin] mark paid failed:', failed.error.message);
      showNotification(`Failed to mark paid: ${failed.error.message}`);
      setBookings(prevBookings);
    } else {
      showNotification(`${bookingIds.length} booking(s) marked paid`);
    }
  }

  async function handleRejectBooking(bookingId: string) {
    const targetBooking = bookings.find((b) => b.id === bookingId);

    setBookings((prev) =>
      prev.map((b) => (b.id === bookingId ? { ...b, status: 'rejected', approved_time: null } : b))
    );

    const { error } = await supabase
      .from('bookings')
      .update({ status: 'rejected', approved_time: null })
      .eq('id', bookingId);

    if (error) {
      console.error('[admin] reject failed:', error.message);
      showNotification(`Failed to decline: ${error.message}`);
    } else {
      showNotification('Booking request declined');
      if (targetBooking) {
        notifyPassengerOfRejection(targetBooking);
      }
    }
  }

  /* ── Seat Capacity Editor ───────────────────────────────── */
  async function handleSeatsTotalChange(newTotal: number) {
    if (!activeTrip || newTotal < 1) return;

    setTrips((prev) =>
      prev.map((t) => (t.id === activeTrip.id ? { ...t, seats_total: newTotal } : t))
    );

    const { error } = await supabase
      .from('trips')
      .update({ seats_total: newTotal })
      .eq('id', activeTrip.id);

    if (error) {
      console.error('[admin] seats update failed:', error.message);
      showNotification(`Failed to update seats: ${error.message}`);
    } else {
      showNotification(`Trip seats updated to ${newTotal}`);
    }
  }

  /* ── Trip Status Actions ───────────────────────────────── */
  async function handleUpdateTripStatus(tripId: string, status: 'scheduled' | 'cancelled' | 'completed' | 'closed') {
    setTrips((prev) =>
      prev.map((t) => (t.id === tripId ? { ...t, status } : t))
    );

    const { error } = await supabase
      .from('trips')
      .update({ status })
      .eq('id', tripId);

    if (error) {
      console.error('[admin] trip status failed:', error.message);
      showNotification(`Failed to update trip status: ${error.message}`);
    } else {
      // The DB trigger deletes all bookings on a cancelled trip; mirror it locally.
      if (status === 'cancelled') {
        setBookings((prev) => prev.filter((b) => b.trip_id !== tripId));
      }
      showNotification(`Trip marked as ${status}`);
    }
  }

  /* ── Reset Trip Rate to Global Default ─────────────────── */
  async function handleResetTripRate(tripId: string) {
    setTrips((prev) =>
      prev.map((t) => (t.id === tripId ? { ...t, rate: null } : t))
    );

    const { error } = await supabase
      .from('trips')
      .update({ rate: null })
      .eq('id', tripId);

    if (error) {
      console.error('[admin] trip rate reset failed:', error.message);
      showNotification(`Failed to reset rate: ${error.message}`);
    } else {
      showNotification('Trip rate reset to global default');
    }
  }

  /* ── Schedule Trip Handler ─────────────────────────────── */
  async function handleScheduleTrip(data: {
    trip_date: string;
    trip_time: string;
    seats_total: number;
    direction: string;
    route_id: string | null;
    rate: number | null;
  }) {
    const selectedDateTime = new Date(`${data.trip_date}T${data.trip_time}`);
    const now = new Date();
    if (selectedDateTime < now) {
      showNotification('Cannot schedule a trip in the past. Please select a future date and time.');
      return;
    }

    const { data: newTrip, error } = await supabase
      .from('trips')
      .insert({
        trip_date: data.trip_date,
        trip_time: data.trip_time,
        seats_total: data.seats_total,
        direction: data.direction,
        route_id: data.route_id,
        rate: data.rate,
        status: 'scheduled',
      })
      .select()
      .single();

    setIsSchedulerOpen(false);

    if (error) {
      console.error('[admin] trip insert failed:', error.message);
      showNotification(`Failed to schedule trip: ${error.message}`);
    } else if (newTrip) {
      setTrips((prev) => [newTrip as Trip, ...prev]);
      setSelectedTripId(newTrip.id);
      showNotification('New trip scheduled successfully!');
      notifyPassengersOfNewTrip(newTrip as Trip);
    }
  }

  // Fire-and-forget — trip already committed, notify failure shouldn't block the UI.
  function notifyPassengersOfNewTrip(trip: Trip) {
    const category = categoryOf(trip.direction);
    const categoryLabel = category === 'campus_to_home' ? 'Campus to Home' : 'Home to Campus';

    void sendNotification('/api/notify/trip-created', {
      tripDate: trip.trip_date,
      tripTime: trip.trip_time,
      category: categoryLabel,
    });
  }

  /* ── Route Preset Handlers ─────────────────────────────── */
  async function handleSavePreset(data: { name: string; stops: string[] }): Promise<boolean> {
    const preset = presetModalState.preset;
    const normStops = (stops: string[]) => stops.map((s) => s.trim().toLowerCase()).join('|');
    const newStopsKey = normStops(data.stops);

    const nameDupe = routePresets.some(
      (r) => r.id !== preset?.id && r.name.trim().toLowerCase() === data.name.trim().toLowerCase()
    );
    if (nameDupe) {
      showNotification(`Preset "${data.name.trim()}" already exists`);
      return false;
    }

    const routeDupe = routePresets.find(
      (r) => r.id !== preset?.id && normStops(r.stops) === newStopsKey
    );
    if (routeDupe) {
      showNotification(`Same route already saved as "${routeDupe.name}"`);
      return false;
    }

    if (preset) {
      // Edit
      setRoutes((prev) =>
        prev.map((r) => (r.id === preset.id ? { ...r, ...data } : r))
      );

      const { error } = await supabase
        .from('routes')
        .update({ name: data.name, stops: data.stops })
        .eq('id', preset.id);

      if (error) {
        showNotification(
          error.code === '23505' ? `Preset "${data.name}" already exists` : `Failed to update preset: ${error.message}`
        );
        return false;
      }
      setPresetModalState({ isOpen: false, preset: null });
      showNotification('Route preset updated');
      return true;
    } else {
      // Create
      const { data: newPreset, error } = await supabase
        .from('routes')
        .insert({ name: data.name, stops: data.stops, is_preset: true })
        .select()
        .single();

      if (error) {
        showNotification(
          error.code === '23505' ? `Preset "${data.name}" already exists` : `Failed to create preset: ${error.message}`
        );
        return false;
      }
      setPresetModalState({ isOpen: false, preset: null });
      if (newPreset) {
        setRoutes((prev) => [...prev, newPreset as Route]);
        showNotification('New route preset created');
      }
      return true;
    }
  }

  async function handleDeletePreset(id: string) {
    setRoutes((prev) => prev.filter((r) => r.id !== id));
    const { error } = await supabase.from('routes').delete().eq('id', id);
    if (error) showNotification(`Failed to delete preset: ${error.message}`);
    else showNotification('Route preset deleted');
  }

  /* ── Passenger Blacklist Handler ───────────────────────── */
  async function handleToggleBlacklist(targetUser: UserRecord) {
    const willBlacklist = !targetUser.is_blacklisted;
    const name = targetUser.full_name || targetUser.email;
    const confirmed = window.confirm(
      willBlacklist
        ? `Blacklist ${name}? They will be blocked from booking seats and viewing the dashboard until unblacklisted.`
        : `Remove ${name} from the blacklist? They will regain normal access immediately.`
    );
    if (!confirmed) return;

    const patch = {
      is_blacklisted: willBlacklist,
      blacklisted_at: willBlacklist ? new Date().toISOString() : null,
    };

    const { error } = await supabase.from('users').update(patch).eq('id', targetUser.id);
    if (error) {
      showNotification(`Failed to update blacklist status: ${error.message}`);
      return;
    }

    setUsers((prev) => prev.map((u) => (u.id === targetUser.id ? { ...u, ...patch } : u)));
    setDetailsUser((prev) => (prev && prev.id === targetUser.id ? { ...prev, ...patch } : prev));
    showNotification(willBlacklist ? `${name} blacklisted` : `${name} unblacklisted`);
  }

  /* ── Global Rate Settings Handler ──────────────────────── */
  async function handleSaveGlobalRate(newRate: number) {
    setGlobalRate(newRate);

    // Try UPDATE first (satisfies RLS UPDATE policy on settings table)
    const { error: updateErr } = await supabase
      .from('settings')
      .update({ rate: newRate })
      .eq('id', 1);

    let settingsOk = !updateErr;

    if (updateErr) {
      // Fallback INSERT if row id=1 did not exist yet
      const { error: insertErr } = await supabase
        .from('settings')
        .insert({ id: 1, rate: newRate });

      if (insertErr) {
        console.error('[admin] rate update error:', updateErr?.message, insertErr?.message);
        showNotification(`Failed to update rate: ${updateErr?.message || insertErr?.message}`);
        return;
      }
      settingsOk = true;
    }

    // Clear any per-trip rate overrides on scheduled trips so they
    // immediately inherit the new global rate instead of a stale one.
    setTrips((prev) =>
      prev.map((t) => (t.status === 'scheduled' ? { ...t, rate: null } : t))
    );

    const { error: clearErr } = await supabase
      .from('trips')
      .update({ rate: null })
      .eq('status', 'scheduled');

    if (clearErr) {
      console.error('[admin] trip rate clear failed:', clearErr.message);
      showNotification('Global rate saved, but failed to clear trip overrides');
      return;
    }

    if (settingsOk) showNotification('Global rate updated for all active trips!');
  }

  return (
    <div className="flex flex-col flex-1 pb-10 max-w-2xl mx-auto w-full">
      <PullToRefresh onRefresh={refreshAll} />
      {/* Toast Notification */}
      <AnimatePresence>
        {statusMessage && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="fixed top-4 right-4 z-50 px-4 py-2.5 rounded-lg bg-panel border border-accent-red/40 text-xs font-mono text-warmwhite shadow-2xl"
          >
            {statusMessage}
          </motion.div>
        )}
      </AnimatePresence>

      {deliveryIssues.length > 0 && (
        <div
          role="alert"
          className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-accent-red/40 bg-accent-red/10 px-4 py-3 text-xs text-warmwhite"
        >
          <div className="min-w-0 space-y-1">
            <p className="font-semibold">Some notifications aren&apos;t being delivered</p>
            {deliveryIssues.map((issue) => (
              <p key={issue} className="break-words text-chrome">{issue}</p>
            ))}
          </div>
          <button
            onClick={() => setDeliveryIssues([])}
            className="shrink-0 font-medium text-accent-red"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Navigation Tabs */}
      <div className="flex items-center gap-1 overflow-x-auto pb-2 mb-6 border-b border-chrome/10 custom-scrollbar">
        {[
          { id: 'bookings', label: 'Bookings & Trip' },
          { id: 'trips', label: 'Trip Directory' },
          { id: 'presets', label: 'Route Presets' },
          { id: 'passengers', label: 'Passengers' },
          { id: 'payments', label: 'Payments' },
          { id: 'settings', label: 'Settings' },
        ].map((tab) => {
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as Tab)}
              className={`px-3.5 py-2 rounded-lg text-xs font-medium whitespace-nowrap transition-colors ${isActive
                ? 'bg-accent-red/10 text-accent-red border border-accent-red/30'
                : 'text-warmwhite/60 hover:text-warmwhite hover:bg-white/5'
                }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: BOOKINGS & ACTIVE TRIP */}
      {activeTab === 'bookings' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="flex flex-col gap-6"
        >
          {/* Active Trip Selector & Seat Capacity Bar */}
          <div className="bezel-shell">
            <div className="bezel-core p-5 flex flex-col gap-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex flex-col gap-2 min-w-0 flex-1">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 min-w-0">
                    <span className="font-mono text-[10px] tracking-widest text-warmwhite/40 uppercase flex-shrink-0">
                      Active Trip Selection
                    </span>
                    <TripFilterToggle
                      scheduledCount={scheduledTrips.length}
                      completedCount={completedTrips.length}
                      closedCount={closedTrips.length}
                      totalCount={trips.length}
                      currentFilter={tripStatusFilter}
                      onSelectFilter={setTripStatusFilter}
                    />
                  </div>

                  {trips.length > TRIP_GROUP_CAP && (
                    <input
                      type="text"
                      value={tripSearchQuery}
                      onChange={(e) => setTripSearchQuery(e.target.value)}
                      placeholder="Search trips by date, time or direction…"
                      className="bg-asphalt text-warmwhite border border-chrome/15 rounded-lg px-3 py-2 text-xs font-mono outline-none focus:border-chrome/40 w-full placeholder:text-warmwhite/30"
                    />
                  )}

                  <select
                    value={selectedTripId}
                    onChange={(e) => setSelectedTripId(e.target.value)}
                    className="bg-asphalt text-warmwhite border border-chrome/15 rounded-lg px-3 py-2 text-xs font-mono outline-none focus:border-chrome/40 w-full truncate"
                  >
                    {filteredTripsForDropdown.length === 0 ? (
                      <option value="">No trips match filter ({tripStatusFilter})</option>
                    ) : (
                      ([
                        { key: 'scheduled' as const, label: 'SCHEDULED TRIPS', list: scheduledTrips, prefix: '' },
                        { key: 'completed' as const, label: 'COMPLETED TRIPS', list: completedTrips, prefix: '[COMPLETED] ' },
                        { key: 'closed' as const, label: 'CLOSED TRIPS', list: closedTrips, prefix: '[CLOSED] ' },
                      ] as const).map(({ key, label, list, prefix }) => {
                        if (list.length === 0 || (tripStatusFilter !== 'all' && tripStatusFilter !== key)) return null;
                        return (
                          <optgroup
                            key={key}
                            label={`— ${label} —${overflow(list) ? ` (showing ${TRIP_GROUP_CAP} of ${list.length}, search to see more)` : ''}`}
                          >
                            {cap(list).map((t) => (
                              <option key={t.id} value={t.id}>
                                {prefix}{t.trip_date} · {formatTime12h(t.trip_time)} ({formatDirection(t.direction) || 'No direction'})
                              </option>
                            ))}
                          </optgroup>
                        );
                      })
                    )}
                  </select>
                </div>

                <button
                  onClick={() => setIsSchedulerOpen(true)}
                  className="flex-shrink-0 px-3.5 py-2 rounded-full bg-accent-red text-white text-xs font-bold uppercase tracking-wide hover:bg-accent-red/90 transition-colors self-start sm:self-auto"
                >
                  + New Trip
                </button>
              </div>

              {activeTrip && (
                <div className="pt-3 border-t border-chrome/10 flex items-center justify-between text-xs">
                  <div className="flex items-center gap-2">
                    <span className="text-warmwhite/60">Seats Capacity:</span>
                    <span className="font-mono font-bold text-warmwhite">
                      {activeTrip.seats_total}
                    </span>
                    <div className="flex items-center gap-1 ml-2">
                      <button
                        onClick={() => handleSeatsTotalChange(activeTrip.seats_total - 1)}
                        disabled={activeTrip.seats_total <= 1}
                        className="px-2 py-0.5 rounded bg-chrome/10 hover:bg-chrome/20 font-mono text-warmwhite disabled:opacity-30"
                      >
                        -
                      </button>
                      <button
                        onClick={() => handleSeatsTotalChange(activeTrip.seats_total + 1)}
                        disabled={activeTrip.seats_total >= 4}
                        className="px-2 py-0.5 rounded bg-chrome/10 hover:bg-chrome/20 font-mono text-warmwhite disabled:opacity-30"
                      >
                        +
                      </button>
                    </div>
                  </div>

                  <div className="font-mono text-warmwhite/60">
                    Status: <span className="text-emerald-400 font-bold uppercase">{activeTrip.status}</span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Bookings List */}
          <div>
            <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase mb-3">
              Passenger Requests ({activeTripBookings.length})
            </h3>

            {activeTripBookings.length === 0 ? (
              <div className="bezel-shell">
                <div className="bezel-core p-6 text-center text-xs text-warmwhite/40">
                  No booking requests for this trip yet.
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {activeTripBookings.map((b) => {
                  const passenger = users.find((u) => u.id === b.user_id);
                  const passengerName = passenger?.full_name || passenger?.email?.split('@')[0] || 'Passenger';

                  return (
                    <div
                      key={b.id}
                      className="bezel-shell"
                    >
                      <div className="bezel-core p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 sm:gap-4">
                        <div className="flex flex-col gap-1 min-w-0">
                          <span className="text-sm font-semibold text-warmwhite break-words">
                            {passengerName}
                          </span>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-mono text-xs bg-chrome/10 text-warmwhite px-2 py-0.5 rounded">
                              Seat {b.seat_number}
                            </span>
                            {b.status === 'pending' && pendingQueueRank.get(b.id) === 1 ? (
                              <span
                                title="First to request — first come, first served"
                                className="font-mono text-[11px] bg-route-green/15 text-route-green border border-route-green/40 px-2 py-0.5 rounded font-bold uppercase"
                              >
                                #1 in queue
                              </span>
                            ) : b.status === 'pending' && pendingQueueRank.has(b.id) ? (
                              <span className="font-mono text-[11px] bg-chrome/10 text-warmwhite/50 px-2 py-0.5 rounded">
                                #{pendingQueueRank.get(b.id)} in queue
                              </span>
                            ) : null}
                            {b.rate_applied !== null && b.rate_applied !== undefined ? (
                              <span className="font-mono text-[11px] bg-amber-500/10 text-amber-400 border border-amber-500/25 px-2 py-0.5 rounded font-semibold">
                                Rs. {b.rate_applied}
                              </span>
                            ) : passenger?.custom_rate !== null && passenger?.custom_rate !== undefined ? (
                              <span className="font-mono text-[11px] bg-amber-500/10 text-amber-400 border border-amber-500/25 px-2 py-0.5 rounded font-semibold">
                                Rs. {passenger.custom_rate} (custom)
                              </span>
                            ) : null}
                          </div>
                          <div className="my-0.5 flex items-center gap-1.5 flex-wrap">
                            {activeTripCategory === 'campus_to_home' ? (
                              <>
                                <LocationBadge location={b.dropoff_location} size="sm" />
                                {b.free_by_time && (
                                  <span className="inline-flex items-center rounded-lg bg-signal-amber/10 border border-signal-amber/25 px-2 py-0.5 text-[11px] font-mono text-signal-amber">
                                    Free by {b.free_by_time}
                                  </span>
                                )}
                              </>
                            ) : (
                              <LocationBadge location={b.pickup_location} size="sm" />
                            )}
                          </div>
                          {b.created_at && (
                            <span className="text-[11px] text-warmwhite/35 font-mono">
                              Requested {formatRequestedAt(b.created_at)}
                            </span>
                          )}
                          {passenger?.whatsapp || passenger?.phone ? (
                            <a
                              href={`https://wa.me/${(passenger.whatsapp || passenger.phone || '').replace(/[^\d+]/g, '')}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-xs text-emerald-400 hover:underline font-mono flex items-center gap-1 w-max"
                            >
                              <span>WhatsApp:</span>
                              <span className="font-bold">{passenger.whatsapp || passenger.phone}</span>
                            </a>
                          ) : (
                            <span className="text-[11px] text-warmwhite/35 font-mono">No WhatsApp set</span>
                          )}
                          {activeTripCategory === 'campus_to_home'
                            ? b.admin_message && (
                              <p className="text-[11px] text-emerald-400 font-mono max-w-[220px] truncate" title={b.admin_message}>
                                Message: {b.admin_message}
                              </p>
                            )
                            : b.approved_time && (
                              <p className="text-[11px] text-emerald-400 font-mono">
                                Approved Time: {formatTime12h(b.approved_time)}
                              </p>
                            )}
                        </div>

                        {/* Status / Actions */}
                        <div className="flex flex-row sm:flex-col items-start gap-2 flex-shrink-0 sm:items-end">
                          {b.status === 'pending' && (
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => setApprovingBooking(b)}
                                className="px-3 py-1.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/40 text-xs font-semibold hover:bg-emerald-500/30 transition-colors"
                              >
                                Approve
                              </button>
                              <button
                                onClick={() => handleRejectBooking(b.id)}
                                className="px-3 py-1.5 rounded-full bg-rose-500/20 text-rose-400 border border-rose-500/40 text-xs font-semibold hover:bg-rose-500/30 transition-colors"
                              >
                                Reject
                              </button>
                            </div>
                          )}

                          {b.status === 'approved' && (
                            <>
                              <span className="px-3 py-1 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/30 text-xs font-mono font-bold uppercase">
                                Approved
                              </span>
                              <button
                                onClick={() => handleCyclePaymentStatus(b.id)}
                                title="Click to cycle payment status"
                                className={`px-3 py-1 rounded-full border text-xs font-mono font-bold uppercase transition-colors ${b.payment_status === 'paid'
                                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                                  : b.payment_status === 'waived'
                                    ? 'bg-chrome/10 text-warmwhite/60 border-chrome/20'
                                    : 'bg-signal-amber/10 text-signal-amber border-signal-amber/30'
                                  }`}
                              >
                                {b.payment_status}
                              </button>
                            </>
                          )}

                          {b.status === 'rejected' && (
                            <span className="px-3 py-1 rounded-full bg-rose-500/10 text-rose-400 border border-rose-500/30 text-xs font-mono font-bold uppercase">
                              Declined
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </motion.div>
      )}

      {/* TAB 2: TRIP DIRECTORY */}
      {activeTab === 'trips' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="flex flex-col gap-4"
        >
          <div className="flex flex-col gap-3 mb-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase">
                Trip Directory ({filteredTripsForDropdown.length})
              </h3>
              <button
                onClick={() => setIsSchedulerOpen(true)}
                className="flex-shrink-0 whitespace-nowrap px-3 py-1.5 rounded-full bg-accent-red text-white text-xs font-bold uppercase tracking-wide hover:bg-accent-red/90 transition-colors"
              >
                + Schedule Trip
              </button>
            </div>

            <TripFilterToggle
              scheduledCount={scheduledTrips.length}
              completedCount={completedTrips.length}
              closedCount={closedTrips.length}
              totalCount={trips.length}
              currentFilter={tripStatusFilter}
              onSelectFilter={setTripStatusFilter}
            />
          </div>

          <div className="flex flex-col gap-3">
            {filteredTripsForDropdown.length === 0 ? (
              <div className="bezel-shell">
                <div className="bezel-core p-8 text-center text-xs font-mono text-warmwhite/40">
                  No trips match current status filter ({tripStatusFilter})
                </div>
              </div>
            ) : (
              filteredTripsForDropdown.map((t) => {
                const unpaidApprovedCount = bookings.filter(
                  (b) => b.trip_id === t.id && b.status === 'approved' && b.payment_status === 'pending'
                ).length;
                const seatsBookedCount = bookings.filter(
                  (b) => b.trip_id === t.id && b.status === 'approved'
                ).length;
                const pendingForTrip = bookings
                  .filter((b) => b.trip_id === t.id && b.status === 'pending')
                  .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
                const oldestPending = pendingForTrip[0];
                const canClose = t.status === 'completed' && unpaidApprovedCount === 0;

                return (
                  <div key={t.id} className="bezel-shell">
                    <div className="bezel-core p-4 flex items-center justify-between gap-4">
                      <div className="flex flex-col gap-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs text-warmwhite font-bold">
                            {t.trip_date} · {formatTime12h(t.trip_time)}
                          </span>
                          <span className={`text-[10px] font-mono px-2 py-0.5 rounded uppercase ${t.status === 'scheduled' ? 'bg-emerald-500/15 text-emerald-400' : 'bg-chrome/10 text-warmwhite/50'
                            }`}>
                            {t.status}
                          </span>
                        </div>
                        <p className="text-xs text-accent-red font-medium truncate">
                          {formatDirection(t.direction) || 'No direction'}
                        </p>
                        <p className="text-[11px] font-mono text-warmwhite/50">
                          Seats: {t.seats_total} · Booked: {seatsBookedCount} · Rate: {t.rate ? `Rs. ${t.rate}` : 'Default'}
                        </p>
                        {pendingForTrip.length > 0 && oldestPending && (
                          <p className="text-[11px] font-mono text-signal-amber">
                            {pendingForTrip.length} pending · oldest requested {formatRequestedAt(oldestPending.created_at)}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-2 flex-wrap">
                        {t.status === 'scheduled' && (
                          <button
                            onClick={() => handleCopyShareMessage(t)}
                            title="Copy WhatsApp marketing message"
                            className="px-2.5 py-1 rounded text-xs bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30 font-semibold"
                          >
                            Copy
                          </button>
                        )}
                        {t.status === 'scheduled' && t.rate !== null && t.rate !== undefined && (
                          <button
                            onClick={() => handleResetTripRate(t.id)}
                            className="px-2.5 py-1 rounded text-xs bg-chrome/10 text-warmwhite/60 hover:bg-chrome/20"
                          >
                            Reset Rate
                          </button>
                        )}
                        {t.status === 'scheduled' && (
                          <>
                            <button
                              onClick={() => handleUpdateTripStatus(t.id, 'completed')}
                              className="px-2.5 py-1 rounded text-xs bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30"
                            >
                              Complete
                            </button>
                            <button
                              onClick={() => {
                                if (window.confirm('Cancel this trip? All of its bookings (pending, approved and rejected) will be permanently deleted.')) {
                                  handleUpdateTripStatus(t.id, 'cancelled');
                                }
                              }}
                              className="px-2.5 py-1 rounded text-xs bg-rose-500/20 text-rose-400 hover:bg-rose-500/30"
                            >
                              Cancel
                            </button>
                          </>
                        )}
                        {t.status === 'completed' && (
                          <button
                            onClick={() => canClose && handleUpdateTripStatus(t.id, 'closed')}
                            disabled={!canClose}
                            title={
                              canClose
                                ? 'Close trip'
                                : `${unpaidApprovedCount} approved booking(s) still pending payment`
                            }
                            className={`px-2.5 py-1 rounded text-xs ${canClose
                              ? 'bg-chrome/20 text-warmwhite hover:bg-chrome/30'
                              : 'bg-chrome/5 text-warmwhite/30 cursor-not-allowed'
                              }`}
                          >
                            Close
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </motion.div>
      )}

      {/* TAB 3: ROUTE PRESETS */}
      {activeTab === 'presets' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="flex flex-col gap-4"
        >
          <div className="flex items-center justify-between mb-2">
            <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase">
              Route Presets ({routePresets.length})
            </h3>
            <button
              onClick={() => setPresetModalState({ isOpen: true, preset: null })}
              className="px-3 py-1.5 rounded-full bg-warmwhite text-asphalt text-xs font-bold uppercase tracking-wide hover:bg-warmwhite/90 transition-colors"
            >
              + Create Preset
            </button>
          </div>

          <div className="flex flex-col gap-3">
            {routePresets.map((r) => (
              <div key={r.id} className="bezel-shell">
                <div className="bezel-core p-4 flex items-center justify-between gap-4">
                  <div className="flex flex-col gap-1 min-w-0">
                    <span className="text-sm font-semibold text-warmwhite">
                      {r.name}
                    </span>
                    <p className="text-xs text-warmwhite/60 font-mono break-words">
                      {r.stops.join(' -> ')}
                    </p>
                  </div>

                  <div className="flex items-center gap-2 flex-shrink-0">
                    <button
                      onClick={() => setPresetModalState({ isOpen: true, preset: r })}
                      className="px-2.5 py-1 rounded text-xs bg-chrome/15 text-warmwhite hover:bg-chrome/25"
                    >
                      Edit
                    </button>
                    <button
                      onClick={() => handleDeletePreset(r.id)}
                      className="px-2.5 py-1 rounded text-xs bg-rose-500/20 text-rose-400 hover:bg-rose-500/30"
                    >
                      Delete
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </motion.div>
      )}

      {/* TAB 4: PASSENGER DIRECTORY */}
      {activeTab === 'passengers' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="flex flex-col gap-4"
        >
          <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase mb-2">
            Registered Users & Passengers ({filteredPassengers.length})
          </h3>

          <input
            type="text"
            value={passengerSearchQuery}
            onChange={(e) => setPassengerSearchQuery(e.target.value)}
            placeholder="Search by name..."
            className="w-full px-3 py-2 rounded-lg bg-panel border border-chrome/15 text-sm text-warmwhite placeholder:text-warmwhite/30 font-mono focus:outline-none focus:border-emerald-500/40 transition-colors"
          />

          <div className="flex flex-col gap-3">
            {filteredPassengers.length === 0 && (
              <p className="text-xs text-warmwhite/40 font-mono text-center py-6">No passengers match &quot;{passengerSearchQuery}&quot;</p>
            )}
            {filteredPassengers.map((u) => {
              const userBookings = bookings.filter((b) => b.user_id === u.id);

              return (
                <div key={u.id} className="bezel-shell">
                  <div className="bezel-core p-4 flex items-center justify-between gap-4">
                    <div className="flex flex-col gap-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-warmwhite">
                          {u.full_name || u.email.split('@')[0]}
                        </span>
                        <span className={`text-[10px] font-mono px-2 py-0.5 rounded uppercase ${u.role === 'admin' ? 'bg-accent-red/20 text-accent-red font-bold' : 'bg-chrome/10 text-warmwhite/50'
                          }`}>
                          {u.role}
                        </span>
                        {u.custom_rate !== null && u.custom_rate !== undefined && (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded uppercase bg-amber-500/15 text-amber-400 border border-amber-500/30 font-semibold tracking-wider">
                            Rs. {u.custom_rate} custom
                          </span>
                        )}
                        {u.is_blacklisted && (
                          <span className="text-[10px] font-mono px-2 py-0.5 rounded uppercase bg-black/50 text-white/70 border border-white/20 font-bold tracking-wider">
                            Blacklisted
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-warmwhite/50 font-mono truncate">{u.email}</p>
                      {u.whatsapp || u.phone ? (
                        <p className="text-xs text-emerald-400 font-mono font-medium">
                          WA: {u.whatsapp || u.phone}
                        </p>
                      ) : (
                        <p className="text-xs text-warmwhite/35 font-mono">No WhatsApp set</p>
                      )}
                      <div className="flex items-center gap-2 text-[11px] font-mono text-warmwhite/40">
                        <span>Bookings count: {userBookings.length}</span>
                        {u.custom_rate !== null && u.custom_rate !== undefined ? (
                          <span className="text-amber-400 font-medium">· Rate: Rs. {u.custom_rate}</span>
                        ) : (
                          <span className="text-warmwhite/30">· Rate: Default</span>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-col gap-2 flex-shrink-0">
                      <button
                        onClick={() => setDetailsUser(u)}
                        className="px-3 py-1.5 rounded-full bg-chrome/10 text-chrome border border-chrome/25 text-xs font-medium hover:bg-chrome/15 transition-colors"
                      >
                        Details
                      </button>
                      <button
                        onClick={() => handleToggleBlacklist(u)}
                        className={`px-3 py-1.5 rounded-full text-xs font-medium transition-colors border ${u.is_blacklisted
                            ? 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/25'
                            : 'bg-rose-500/15 text-rose-400 border-rose-500/30 hover:bg-rose-500/25'
                          }`}
                      >
                        {u.is_blacklisted ? 'Unblacklist' : 'Blacklist'}
                      </button>
                      {u.whatsapp || u.phone ? (
                        <a
                          href={`https://wa.me/${(u.whatsapp || u.phone || '').replace(/[^\d+]/g, '')}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-3 py-1.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30 text-xs font-medium hover:bg-emerald-500/25 transition-colors text-center"
                        >
                          WhatsApp
                        </a>
                      ) : (
                        <span className="px-3 py-1.5 rounded-full bg-chrome/5 text-warmwhite/30 text-xs font-mono text-center">
                          No WA
                        </span>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </motion.div>
      )}

      {/* TAB 4B: PAYMENT ANALYSIS */}
      {activeTab === 'payments' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="flex flex-col gap-4"
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase">
              Payment Analysis
            </h3>
            <div className="flex items-center gap-2 text-xs font-mono">
              <input
                type="date"
                value={paymentsFromDate}
                onChange={(e) => setPaymentsFromDate(e.target.value)}
                className="bg-panel border border-chrome/20 rounded px-2 py-1 text-warmwhite/70"
              />
              <span className="text-warmwhite/30">to</span>
              <input
                type="date"
                value={paymentsToDate}
                onChange={(e) => setPaymentsToDate(e.target.value)}
                className="bg-panel border border-chrome/20 rounded px-2 py-1 text-warmwhite/70"
              />
              {(paymentsFromDate || paymentsToDate) && (
                <button
                  onClick={() => { setPaymentsFromDate(''); setPaymentsToDate(''); }}
                  className="px-2 py-1 rounded bg-chrome/10 text-warmwhite/50 hover:bg-chrome/20"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Trip counts strip */}
          <div className="flex items-center gap-4 flex-wrap font-mono text-[11px] text-warmwhite/50">
            <span>Scheduled <span className="text-chrome font-bold">{scheduledTrips.length}</span></span>
            <span>Completed <span className="text-chrome font-bold">{completedTrips.length}</span></span>
            <span>Closed <span className="text-chrome font-bold">{closedTrips.length}</span></span>
            <span>Total <span className="text-chrome font-bold">{scheduledTrips.length + completedTrips.length + closedTrips.length}</span></span>
          </div>

          {/* Stat strip */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[11px] font-mono uppercase tracking-widest text-warmwhite/40">Collected</span>
                <span className="font-mono text-lg font-bold text-emerald-400">Rs. {paymentStats.paidAmount}</span>
                <span className="text-[10px] font-mono text-warmwhite/35">{paymentStats.paidCount} bookings</span>
              </div>
            </div>
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[11px] font-mono uppercase tracking-widest text-warmwhite/40">Pending</span>
                <span className="font-mono text-lg font-bold text-signal-amber">Rs. {paymentStats.pendingAmount}</span>
                <span className="text-[10px] font-mono text-warmwhite/35">{paymentStats.pendingCount} bookings</span>
              </div>
            </div>
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[11px] font-mono uppercase tracking-widest text-warmwhite/40">Waived</span>
                <span className="font-mono text-lg font-bold text-warmwhite/60">Rs. {paymentStats.waivedAmount}</span>
                <span className="text-[10px] font-mono text-warmwhite/35">{paymentStats.waivedCount} bookings</span>
              </div>
            </div>
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[10px] font-mono uppercase tracking-widest text-warmwhite/40">Collection Rate</span>
                <span className="font-mono text-lg font-bold text-chrome">{paymentStats.collectionRate}%</span>
                <span className="text-[10px] font-mono text-warmwhite/35">paid / (paid+pending)</span>
              </div>
            </div>
          </div>

          {/* Collected by method */}
          <div className="grid grid-cols-2 gap-3">
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[11px] font-mono uppercase tracking-widest text-warmwhite/40">Online</span>
                <span className="font-mono text-lg font-bold text-emerald-400">Rs. {paymentStats.onlineAmount}</span>
                <span className="text-[10px] font-mono text-warmwhite/35">{paymentStats.onlineCount} bookings</span>
              </div>
            </div>
            <div className="bezel-shell">
              <div className="bezel-core p-4 flex flex-col gap-1">
                <span className="text-[11px] font-mono uppercase tracking-widest text-warmwhite/40">Cash</span>
                <span className="font-mono text-lg font-bold text-emerald-400">Rs. {paymentStats.cashAmount}</span>
                <span className="text-[10px] font-mono text-warmwhite/35">{paymentStats.cashCount} bookings</span>
              </div>
            </div>
          </div>

          {/* Pending passengers */}
          <h4 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/60 uppercase mt-2">
            Pending Payments ({pendingPassengerRows.length})
          </h4>
          <div className="flex flex-col gap-3">
            {pendingPassengerRows.length === 0 ? (
              <div className="bezel-shell">
                <div className="bezel-core p-6 text-center text-xs font-mono text-warmwhite/40">
                  Nothing outstanding
                </div>
              </div>
            ) : (
              pendingPassengerRows.map(({ booking, trip, user, amount }) => (
                <div key={booking.id} className="bezel-shell">
                  <div className="bezel-core p-4 flex items-center justify-between gap-4">
                    <div className="flex flex-col gap-1 min-w-0">
                      <span className="text-sm font-semibold text-warmwhite truncate">
                        {user?.full_name || user?.email?.split('@')[0] || 'Unknown'}
                      </span>
                      <p className="text-[11px] font-mono text-warmwhite/50">
                        {trip ? `${trip.trip_date} · ${formatDirection(trip.direction)}` : 'Trip removed'} · Rs. {amount}
                      </p>
                    </div>
                    <button
                      onClick={() => handleCyclePaymentStatus(booking.id)}
                      title="Click to cycle payment status"
                      className="flex-shrink-0 px-2.5 py-1 rounded text-xs bg-signal-amber/20 text-signal-amber hover:bg-signal-amber/30"
                    >
                      pending
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Per-trip breakdown */}
          <h4 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/60 uppercase mt-2">
            Per-Trip Breakdown
          </h4>
          <div className="flex flex-col gap-3">
            {paymentsTrips.length === 0 ? (
              <div className="bezel-shell">
                <div className="bezel-core p-8 text-center text-xs font-mono text-warmwhite/40">
                  No trips in selected range
                </div>
              </div>
            ) : (
              sortTripsCustom(paymentsTrips).map((t) => {
                const tripBookings = paymentStats.relevant.filter((b) => b.trip_id === t.id);
                if (tripBookings.length === 0) return null;
                const paid = tripBookings.filter((b) => b.payment_status === 'paid');
                const pending = tripBookings.filter((b) => b.payment_status === 'pending');
                const waived = tripBookings.filter((b) => b.payment_status === 'waived');
                const pendingAmt = pending.reduce((sum, b) => sum + fareFor(b, t, globalRate), 0);

                return (
                  <div key={t.id} className="bezel-shell">
                    <div className="bezel-core p-4 flex items-center justify-between gap-4">
                      <div className="flex flex-col gap-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-xs text-warmwhite font-bold">
                            {t.trip_date} · {formatTime12h(t.trip_time)}
                          </span>
                          <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded uppercase font-bold tracking-wider ${t.status === 'completed'
                              ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40'
                              : t.status === 'closed'
                                ? 'bg-white/10 text-white/50 border border-white/20'
                                : t.status === 'cancelled'
                                  ? 'bg-red-500/20 text-red-400 border border-red-500/40'
                                  : 'bg-blue-500/20 text-blue-400 border border-blue-500/40'
                            }`}>
                            {t.status}
                          </span>
                        </div>
                        <p className="text-xs text-accent-red font-medium truncate">
                          {formatDirection(t.direction) || 'No direction'}
                        </p>
                        <p className="text-[11px] font-mono text-warmwhite/50">
                          Paid: {paid.length} · Pending: {pending.length} · Waived: {waived.length}
                          {pendingAmt > 0 && <> · Owed: Rs. {pendingAmt}</>}
                        </p>
                      </div>
                      {pending.length > 0 && (
                        <button
                          onClick={() => handleMarkTripPaid(t.id)}
                          className="flex-shrink-0 px-2.5 py-1 rounded text-xs bg-emerald-500/20 text-emerald-400 hover:bg-emerald-500/30"
                        >
                          Mark All Paid
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </motion.div>
      )}

      {/* TAB 5: GLOBAL SETTINGS */}
      {activeTab === 'settings' && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25 }}
          className="bezel-shell"
        >
          <div className="bezel-core p-6 flex flex-col gap-4">
            <h3 className="font-mono text-xs font-semibold tracking-widest text-warmwhite/80 uppercase">
              Global Application Settings
            </h3>

            <div>
              <label className="block text-xs text-warmwhite/60 mb-1">
                Default Trip Rate (Rs.)
              </label>
              <div className="flex items-center gap-3">
                <input
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={globalRate !== null && globalRate !== undefined ? globalRate : ''}
                  onChange={(e) => {
                    const cleaned = e.target.value.replace(/[^\d.]/g, '');
                    setGlobalRate(cleaned === '' ? null : parseFloat(cleaned));
                  }}
                  placeholder="e.g. 200"
                  className="bg-asphalt text-warmwhite font-mono border border-chrome/15 rounded-lg px-3 py-2 text-sm outline-none focus:border-chrome/35 w-40"
                />
                <button
                  onClick={() => globalRate !== null && handleSaveGlobalRate(globalRate)}
                  className="px-4 py-2 rounded-full bg-accent-red text-white text-xs font-bold uppercase hover:bg-accent-red/90 transition-colors"
                >
                  Save Rate
                </button>
              </div>
            </div>
          </div>
        </motion.div>
      )}

      {/* MODALS */}
      {approvingBooking && (
        <AdminApprovalModal
          passengerName={
            users.find((u) => u.id === approvingBooking.user_id)?.full_name || 'Passenger'
          }
          seatNumber={approvingBooking.seat_number}
          category={categoryOf(trips.find((t) => t.id === approvingBooking.trip_id)?.direction)}
          pickupLocation={approvingBooking.pickup_location}
          dropoffLocation={approvingBooking.dropoff_location}
          freeByTime={approvingBooking.free_by_time}
          onConfirm={handleApproveConfirm}
          onCancel={() => setApprovingBooking(null)}
        />
      )}

      {paymentMethodModalRows && (
        <PaymentMethodModal
          rows={paymentMethodModalRows}
          onConfirm={handleConfirmPaymentMethods}
          onCancel={() => setPaymentMethodModalRows(null)}
        />
      )}

      {isSchedulerOpen && (
        <TripSchedulerModal
          presets={routePresets}
          onConfirm={handleScheduleTrip}
          onCancel={() => setIsSchedulerOpen(false)}
        />
      )}

      {presetModalState.isOpen && (
        <RoutePresetModal
          presetToEdit={presetModalState.preset}
          onConfirm={handleSavePreset}
          onCancel={() => setPresetModalState({ isOpen: false, preset: null })}
        />
      )}

      {detailsUser && (
        <PassengerDetailsModal
          key={detailsUser.id}
          passengerName={detailsUser.full_name || detailsUser.email.split('@')[0]}
          passengerEmail={detailsUser.email}
          bookings={bookings.filter((b) => b.user_id === detailsUser.id)}
          trips={trips}
          routes={routes}
          globalRate={globalRate}
          customRate={detailsUser.custom_rate}
          isBlacklisted={detailsUser.is_blacklisted}
          onToggleBlacklist={() => handleToggleBlacklist(detailsUser)}
          onClose={() => setDetailsUser(null)}
          onSaveCustomRate={async (rate) => {
            const { error } = await supabase
              .from('users')
              .update({ custom_rate: rate })
              .eq('id', detailsUser.id);
            if (!error) {
              setUsers((prev) =>
                prev.map((u) => (u.id === detailsUser.id ? { ...u, custom_rate: rate } : u))
              );
              setDetailsUser((prev) => (prev ? { ...prev, custom_rate: rate } : prev));
              showNotification(
                rate !== null
                  ? `Custom rate Rs. ${rate} saved for ${detailsUser.full_name || detailsUser.email}`
                  : `Custom rate reset to default for ${detailsUser.full_name || detailsUser.email}`
              );
            } else {
              console.error('[admin] Failed to save custom rate:', error.message);
              showNotification(`Failed to save custom rate: ${error.message}`);
            }
          }}
        />
      )}
    </div>
  );
}
