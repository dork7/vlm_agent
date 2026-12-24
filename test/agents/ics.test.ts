import { ObjectId } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { appointmentUid, escapeText, fold, IcsError, renderAppointmentIcs, type IcsAppointment } from '../../src/agents/ics.ts';
import { wallClockToInstant } from '../../src/time.ts';

// Synthetic fixture: 2026-12-10 18:30 Dubai is 14:30Z.
const at = new Date('2026-12-10T14:30:00Z');
const stamp = new Date('2026-12-09T08:00:00.123Z');
const base = (): IcsAppointment => ({ _id: new ObjectId('6566a0000000000000000001'), listingSummary: '2 bed in Marina', scheduledFor: at, state: 'confirmed' });
const props = (ics: string) => Object.fromEntries(ics.replace(/\r\n /g, '').split('\r\n').filter(Boolean)
  .filter((line) => !line.startsWith('BEGIN:') && !line.startsWith('END:'))
  .map((line) => { const i = line.indexOf(':'); return [line.slice(0, i), line.slice(i + 1)]; }));

describe('Appointment ICS rendering', () => {
  it('renders a confirmed Appointment as one VEVENT in Asia/Dubai time from the stored instant', () => {
    const ics = renderAppointmentIcs(base(), { stamp });
    expect(ics.endsWith('\r\n')).toBe(true);
    expect(ics.split('\r\n').every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true);
    expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(1);
    const p = props(ics);
    expect(p).toMatchObject({
      METHOD: 'PUBLISH', 'DTSTART;TZID=Asia/Dubai': '20261210T183000', 'DTEND;TZID=Asia/Dubai': '20261210T190000',
      DTSTAMP: '20261209T080000Z', SEQUENCE: '0', STATUS: 'CONFIRMED', SUMMARY: 'Viewing: 2 bed in Marina',
      TZOFFSETFROM: '+0400', TZOFFSETTO: '+0400',
    });
    expect(p.UID).toBe(appointmentUid(base()._id));
    expect(ics).not.toMatch(/^LOCATION|^GEO|^ATTENDEE|^ORGANIZER/m);
    // A client that honours TZID lands on the stored instant (K5).
    const [, d, t] = /^(\d{8})T(\d{4})00$/.exec(p['DTSTART;TZID=Asia/Dubai']!)!;
    const back = wallClockToInstant(`${d!.slice(0, 4)}-${d!.slice(4, 6)}-${d!.slice(6)}`, `${t!.slice(0, 2)}:${t!.slice(2)}`, 'Asia/Dubai');
    expect(back.toISOString()).toBe('2026-12-10T14:30:00.000Z');
  });

  it('keeps the UID stable and increments SEQUENCE for each accepted reschedule only', () => {
    const first = props(renderAppointmentIcs(base(), { stamp }));
    const moved = { ...base(), scheduledFor: new Date('2026-12-10T15:00:00Z'), timeHistory: [
      { previousAt: at, requestedAt: new Date('2026-12-10T16:00:00Z'), decidedAt: stamp, accepted: false },
      { previousAt: at, requestedAt: new Date('2026-12-10T15:00:00Z'), decidedAt: stamp, accepted: true },
    ] };
    const second = props(renderAppointmentIcs(moved, { stamp }));
    expect(second.UID).toBe(first.UID);
    expect(second.SEQUENCE).toBe('1');
    expect(second['DTSTART;TZID=Asia/Dubai']).toBe('20261210T190000');
    const other = props(renderAppointmentIcs({ ...base(), _id: new ObjectId() }, { stamp }));
    expect(other.UID).not.toBe(first.UID);
  });

  it('renders cancellation with STATUS:CANCELLED, METHOD:CANCEL, the same UID and a higher SEQUENCE', () => {
    const appointment = { ...base(), timeHistory: [{ previousAt: at, requestedAt: at, decidedAt: stamp, accepted: true }] };
    const live = props(renderAppointmentIcs(appointment, { stamp }));
    const cancelled = props(renderAppointmentIcs(appointment, { stamp, cancelled: true }));
    expect(cancelled).toMatchObject({ METHOD: 'CANCEL', STATUS: 'CANCELLED', UID: live.UID, SEQUENCE: '2' });
    expect(Number(cancelled.SEQUENCE)).toBeGreaterThan(Number(live.SEQUENCE));
  });

  it('refuses Appointments that are not confirmed and bad durations', () => {
    for (const state of ['requested', 'declined'] as const) {
      expect(() => renderAppointmentIcs({ ...base(), state }, { stamp })).toThrow(IcsError);
    }
    expect(props(renderAppointmentIcs({ ...base(), state: 'location-shared' }, { stamp })).STATUS).toBe('CONFIRMED');
    expect(props(renderAppointmentIcs({ ...base(), state: 'reschedule-requested' }, { stamp }))['DTSTART;TZID=Asia/Dubai']).toBe('20261210T183000');
    expect(() => renderAppointmentIcs(base(), { stamp, durationMinutes: 0 })).toThrow(IcsError);
    expect(props(renderAppointmentIcs(base(), { stamp, durationMinutes: 45 }))['DTEND;TZID=Asia/Dubai']).toBe('20261210T191500');
  });

  it('escapes text and folds long lines without splitting characters', () => {
    const ics = renderAppointmentIcs({ ...base(), listingSummary: 'Studio; quiet, "sea view"\\ in ' + 'دبي مارينا '.repeat(8) }, { stamp });
    const summary = props(ics).SUMMARY!;
    expect(summary.startsWith('Viewing: Studio\\; quiet\\, "sea view"\\\\ in ')).toBe(true);
    expect(summary).toContain('دبي مارينا');
    expect(fold('x'.repeat(75))).toBe('x'.repeat(75));
    expect(fold('x'.repeat(160)).split('\r\n ').map((part) => part.length)).toEqual([75, 74, 11]);
  });

  it('escapes every line break, including a lone CR, so SUMMARY never carries a bare CR (#88)', () => {
    expect(escapeText('a\rb')).toBe('a\\nb');
    expect(escapeText('a\r\nb\nc\r')).toBe('a\\nb\\nc\\n');
    const ics = renderAppointmentIcs({ ...base(), listingSummary: 'Marina\rUnit 4' }, { stamp });
    expect(ics.replace(/\r\n/g, '')).not.toContain('\r');
    expect(props(ics).SUMMARY).toBe('Viewing: Marina\\nUnit 4');
  });
});
