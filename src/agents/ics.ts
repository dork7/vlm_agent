import type { ObjectId } from "mongodb";
import { instantToWallClock } from "../time.ts";
import type { AppointmentDoc } from "./types.ts";

/**
 * Renders one Appointment as an iCalendar (RFC 5545) VEVENT for the manual-vs-ICS comparison (#37, #73).
 * Pure and not wired to customers: nothing here sends, stores or links the file.
 *
 * - DTSTART and DTEND carry `TZID=Asia/Dubai` wall-clock times computed from the stored instant.
 * - UID is derived only from the Appointment ID, so every revision of one viewing shares it.
 * - SEQUENCE counts accepted reschedules, plus one more when the viewing is cancelled.
 * - Cancellation renders `METHOD:CANCEL` and `STATUS:CANCELLED` for the same UID.
 * - No LOCATION: the unit's private location is never included.
 */
export const ICS_TIMEZONE = "Asia/Dubai";
export const DEFAULT_VIEWING_MINUTES = 30;
const UID_DOMAIN = "viewings.vlm-agent.invalid";

export type IcsAppointment = Pick<AppointmentDoc, "listingSummary" | "scheduledFor" | "state" | "timeHistory"> & { _id: ObjectId };

export type IcsOptions = {
  /** When the file is generated; written as the UTC DTSTAMP. */
  stamp: Date;
  /** Renders the cancellation of a viewing that was confirmed. */
  cancelled?: boolean;
  durationMinutes?: number;
};

export class IcsError extends Error {}

/** States in which a viewing time has been confirmed by the Property Agent. A pending reschedule keeps the confirmed time. */
const CONFIRMED_STATES = new Set<AppointmentDoc["state"]>(["confirmed", "location-shared", "reschedule-requested"]);

export function appointmentUid(id: ObjectId): string {
  return `appointment-${id.toHexString()}@${UID_DOMAIN}`;
}

/** Accepted reschedules move the confirmed time; a declined request leaves the event unchanged. */
export function appointmentSequence(appointment: Pick<AppointmentDoc, "timeHistory">, cancelled = false): number {
  const moves = (appointment.timeHistory ?? []).filter((entry) => entry.accepted).length;
  return moves + (cancelled ? 1 : 0);
}

export function renderAppointmentIcs(appointment: IcsAppointment, options: IcsOptions): string {
  if (!CONFIRMED_STATES.has(appointment.state)) {
    throw new IcsError(`Only a confirmed Appointment can be rendered; this one is ${appointment.state}.`);
  }
  const minutes = options.durationMinutes ?? DEFAULT_VIEWING_MINUTES;
  if (!Number.isInteger(minutes) || minutes <= 0) throw new IcsError("Duration must be a positive whole number of minutes.");
  const start = appointment.scheduledFor;
  const end = new Date(start.getTime() + minutes * 60_000);
  const cancelled = options.cancelled === true;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//vlm-agent//Viewing ICS//EN",
    "CALSCALE:GREGORIAN",
    `METHOD:${cancelled ? "CANCEL" : "PUBLISH"}`,
    // Asia/Dubai has stayed at +04:00 without daylight saving since 1920.
    "BEGIN:VTIMEZONE",
    `TZID:${ICS_TIMEZONE}`,
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0400",
    "TZOFFSETTO:+0400",
    "TZNAME:+04",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    `UID:${appointmentUid(appointment._id)}`,
    `SEQUENCE:${appointmentSequence(appointment, cancelled)}`,
    `DTSTAMP:${utc(options.stamp)}`,
    `DTSTART;TZID=${ICS_TIMEZONE}:${dubai(start)}`,
    `DTEND;TZID=${ICS_TIMEZONE}:${dubai(end)}`,
    `SUMMARY:${escapeText(`Viewing: ${appointment.listingSummary}`)}`,
    `STATUS:${cancelled ? "CANCELLED" : "CONFIRMED"}`,
    "TRANSP:OPAQUE",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return lines.map(fold).join("\r\n") + "\r\n";
}

function dubai(instant: Date): string {
  const { date, time } = instantToWallClock(instant, ICS_TIMEZONE);
  return `${date.replaceAll("-", "")}T${time.replace(":", "")}00`;
}

function utc(instant: Date): string {
  return instant.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** RFC 5545 §3.3.11 TEXT escaping. CRLF, LF and a lone CR all become `\n`, so no bare CR reaches the output (#88). */
export function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n/g, "\\n");
}

/** RFC 5545 §3.1: lines longer than 75 octets continue on the next line after CRLF and a space, never splitting a UTF-8 character. */
export function fold(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    const limit = parts.length === 0 ? 75 : 74;
    if (size + bytes > limit) { parts.push(current); current = ""; size = 0; }
    current += char;
    size += bytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}
