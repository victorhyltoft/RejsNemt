"use client";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { Realtime } from "@/lib/types";
import { fmtSecs, rtAge, rtSource, rtStatus } from "@/lib/client";
import { Icon } from "./Icons";

export function RtIcon({ rt, sm }: { rt?: Realtime | null; sm?: boolean }) {
  const live = !!rt?.live;
  const title = live ? "Live-data fra Rejseplanen" : "Kun køreplan – ingen live-data";
  return (
    <span className={"rti" + (live ? " live" : " sched") + (sm ? " sm" : "")} title={title} aria-label={title}>
      <Icon name={live ? "live" : "clock"} />
    </span>
  );
}

/**
 * A trip's live status ("Forsinket 3 min") as a button. Tapping it shows when the operator last updated the
 * prediction and what it is based on: a delay is only as good as its age, and a prediction the operator stopped
 * sending looks the same as a fresh one otherwise. `variant` "tag" is the pill on the line sheet, "line" the
 * status line under a leg of a journey.
 */
export function RtBadge({ rt, variant = "tag", suffix = "", style }: { rt?: Realtime | null; variant?: "tag" | "line"; suffix?: string; style?: CSSProperties }) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(0);
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => {
      clearInterval(tick);
      document.removeEventListener("pointerdown", away);
    };
  }, [open]);
  const st = rtStatus(rt);
  const cls = variant === "tag" ? "tag" + (st.cls === "late" ? " warn" : "") : "rtline " + st.cls;
  return (
    <span className={"rtb rtb-" + variant} ref={box} style={style}>
      <button type="button" className={cls} aria-expanded={open} onClick={(e) => (e.stopPropagation(), setOpen((o) => !o))}>
        <RtIcon rt={rt} sm />
        <span>{st.label}{suffix}</span>
      </button>
      {open && (
        <span className="rtpop" role="status">
          {rt?.live && rt.source !== "mock" && (
            <>
              <b>{rtAge(rt, now)}</b>
              <span>Sidst opdateret kl. {fmtSecs(rt.at)}</span>
            </>
          )}
          <span className="src">{rtSource(rt)}</span>
        </span>
      )}
    </span>
  );
}

export const rtIconHtml = (rt?: Realtime | null) =>
  rt?.live
    ? '<span class="rti live sm" title="Live-data"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="2.5" fill="currentColor"/><path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14"/></svg></span>'
    : '<span class="rti sched sm" title="Kun køreplan"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>';
