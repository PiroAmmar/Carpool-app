"use client";

import { useEffect, useState } from "react";

function urlBase64ToUint8Array(base64String: string) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = atob(base64);
  return Uint8Array.from([...rawData].map((c) => c.charCodeAt(0)));
}

// A subscription is tied to the VAPID key it was created with; pushes signed
// with any other key are refused.
function usesCurrentKey(sub: PushSubscription) {
  const used = sub.options.applicationServerKey;
  const current = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
  if (!used || !current) return true;
  const expected = urlBase64ToUint8Array(current);
  const actual = new Uint8Array(used);
  return actual.length === expected.length && actual.every((byte, i) => byte === expected[i]);
}

// Saving is an upsert, so calling this for an already-saved device is harmless.
function saveSubscription(sub: PushSubscription) {
  const json = sub.toJSON();
  return fetch("/api/push/subscribe", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
  });
}

type Status = "unsupported" | "denied" | "unsubscribed" | "subscribed" | "checking";

export function PushToggle() {
  const [status, setStatus] = useState<Status>("checking");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let mounted = true;

    async function checkSubscription() {
      if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
        if (mounted) setStatus("unsupported");
        return;
      }
      if (Notification.permission === "denied") {
        if (mounted) setStatus("denied");
        return;
      }

      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (!sub || !usesCurrentKey(sub)) {
          if (mounted) setStatus("unsubscribed");
          return;
        }

        // The browser can hold a subscription the server has lost. Re-save it so
        // "on" means alerts will really be sent. Being offline or
        // rate-limited proves nothing, so neither counts as "off".
        const res = await saveSubscription(sub).catch(() => null);
        if (mounted) setStatus(res && !res.ok && res.status !== 429 ? "unsubscribed" : "subscribed");
      } catch (err) {
        console.error("[push] Failed to get subscription:", err);
      }
    }

    checkSubscription();

    return () => {
      mounted = false;
    };
  }, []);

  async function subscribe() {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      // "default" means the prompt was dismissed — they can still be asked again.
      setStatus(permission === "denied" ? "denied" : "unsubscribed");
      return;
    }

    const reg = await navigator.serviceWorker.ready;
    const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    if (!publicKey) {
      throw new Error("NEXT_PUBLIC_VAPID_PUBLIC_KEY not set");
    }

    // Start clean: a leftover subscription may use an old VAPID key or belong to
    // another account that was signed in on this device.
    const existing = await reg.pushManager.getSubscription();
    await existing?.unsubscribe();

    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });

    const res = await saveSubscription(sub);
    if (!res.ok) throw new Error(`Saving the subscription failed (${res.status})`);

    setStatus("subscribed");
  }

  async function unsubscribe() {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) {
      setStatus("unsubscribed");
      return;
    }

    const endpoint = sub.endpoint;
    await sub.unsubscribe();
    await fetch("/api/push/subscribe", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ endpoint }),
    });

    setStatus("unsubscribed");
  }

  async function handleClick() {
    setBusy(true);
    setError(null);
    try {
      await (status === "subscribed" ? unsubscribe() : subscribe());
    } catch (err) {
      console.error("[push] toggle failed:", err);
      setError("Couldn't update notifications. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (status === "checking") return null;

  if (status === "unsupported") {
    return (
      <p className="text-xs text-chrome/60">
        Notifications aren&apos;t supported on this browser.
      </p>
    );
  }

  if (status === "denied") {
    return (
      <p className="text-xs text-chrome/60">
        Notifications blocked — enable them in your browser settings to get trip alerts.
      </p>
    );
  }

  return (
    <>
      <button
        onClick={handleClick}
        disabled={busy}
        className={
          status === "subscribed"
            ? "rounded-md border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-medium text-emerald-500 hover:bg-emerald-500/15"
            : "rounded-md border border-signal-amber/40 bg-signal-amber/10 px-3 py-1.5 text-xs font-medium text-signal-amber hover:bg-signal-amber/15"
        }
      >
        {status === "subscribed" ? "Disable trip notifications" : "Enable trip notifications"}
      </button>
      {error && <p role="alert" className="text-xs text-accent-red">{error}</p>}
    </>
  );
}
