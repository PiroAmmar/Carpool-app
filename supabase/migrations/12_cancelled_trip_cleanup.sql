-- ============================================================
-- 12_cancelled_trip_cleanup.sql — Ammar FAST Carpool
-- Cancelling a trip deletes every booking on it (pending,
-- approved and rejected). Done in the database so it holds no
-- matter where the status change comes from, and because admins
-- have no DELETE policy on bookings.
-- seat_occupancy rows go with them via its FK cascade.
-- Run manually in Supabase SQL editor. Safe to re-run.
-- ============================================================

-- ① Trigger: when a trip moves to 'cancelled', drop its bookings.
create or replace function public.delete_bookings_on_trip_cancel()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' then
    delete from public.bookings where trip_id = new.id;
  end if;
  return new;
end;
$$;

drop trigger if exists trips_delete_bookings_on_cancel on public.trips;

create trigger trips_delete_bookings_on_cancel
  after update of status on public.trips
  for each row execute function public.delete_bookings_on_trip_cancel();

-- ② Backfill: clear bookings left on trips that were already cancelled.
delete from public.bookings b
using public.trips t
where b.trip_id = t.id
  and t.status = 'cancelled';

NOTIFY pgrst, 'reload schema';
