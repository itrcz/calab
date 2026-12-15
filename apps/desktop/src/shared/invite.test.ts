import { describe, expect, it } from 'vitest';
import { parseBody } from '../main/mail/mime';
import { findInvite, INVITE_FILE_NAME, INVITE_MAX_BYTES, inviteCalendarState, isCalendarPart, parseInvite, wallToInstant } from './invite';
import { windowsToIana } from './windowsZones';

const CRLF = (s: string): string => s.trim().split('\n').join('\r\n') + '\r\n';

/** An Outlook / Exchange REQUEST: VTIMEZONE + `TZID=Russian Standard Time`, RSVP attendees, a folded line. */
const OUTLOOK = CRLF(`
BEGIN:VCALENDAR
METHOD:REQUEST
PRODID:Microsoft Exchange Server 2010
VERSION:2.0
BEGIN:VTIMEZONE
TZID:Russian Standard Time
BEGIN:STANDARD
DTSTART:16010101T000000
TZOFFSETFROM:+0300
TZOFFSETTO:+0300
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:16010101T000000
TZOFFSETFROM:+0300
TZOFFSETTO:+0300
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
ORGANIZER;CN="Ivanov, Petr":MAILTO:p.ivanov@corp.example
ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Anna Sokolova:MAILTO:anna@corp.example
ATTENDEE;ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Boris:MAILTO:boris@corp.example
DESCRIPTION;LANGUAGE=en-US:Agenda:\\n1. Release\\, plan\\n
SUMMARY;LANGUAGE=en-US:Release sync
DTSTART;TZID=Russian Standard Time:20261117T170000
DTEND;TZID=Russian Standard Time:20261117T180000
UID:040000008200E00074C5B7101A82E00800000000AABBCC
LOCATION:https://meet.corp.example/j/123456?pwd=abc
 def
SEQUENCE:2
END:VEVENT
END:VCALENDAR
`);

describe('parseInvite', () => {
  const inv = parseInvite(OUTLOOK, '1');

  it('reads the Outlook sample', () => {
    expect(inv).not.toBeNull();
    expect(inv?.method).toBe('REQUEST');
    expect(inv?.title).toBe('Release sync');
    expect(inv?.uid).toBe('040000008200E00074C5B7101A82E00800000000AABBCC');
    expect(inv?.sequence).toBe(2);
    expect(inv?.cancelled).toBe(false);
    expect(inv?.attachmentId).toBe('1');
    expect(inv?.location).toBe('https://meet.corp.example/j/123456?pwd=abcdef');
    expect(inv?.description).toBe('Agenda:\n1. Release, plan');
    expect(inv?.organizer).toEqual({ name: 'Ivanov, Petr', email: 'p.ivanov@corp.example' });
    expect(inv?.attendees).toEqual([
      { name: 'Anna Sokolova', email: 'anna@corp.example' },
      { name: 'Boris', email: 'boris@corp.example', optional: true },
    ]);
  });

  it('Russian Standard Time 17:00 is 14:00 UTC (Moscow) and 18:00 in Dubai', () => {
    expect(inv?.tz).toBe('Europe/Moscow');
    expect(inv?.start).toBe(Date.UTC(2026, 10, 17, 14, 0, 0));
    expect(inv?.end).toBe(Date.UTC(2026, 10, 17, 15, 0, 0));
    const dubai = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Dubai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(inv?.start);
    expect(dubai).toBe('18:00');
  });

  it('falls back to the VTIMEZONE offset for a zone name nobody knows', () => {
    const src = OUTLOOK.replaceAll('Russian Standard Time', 'Corp Custom Time');
    const r = parseInvite(src, '1');
    expect(r?.tz).toBe('');
    expect(r?.start).toBe(Date.UTC(2026, 10, 17, 14, 0, 0));
  });

  it('reads UTC, IANA and all-day stamps; METHOD:CANCEL is cancelled', () => {
    const utc = parseInvite(CRLF('BEGIN:VCALENDAR\nMETHOD:CANCEL\nBEGIN:VEVENT\nUID:a\nDTSTART:20261117T140000Z\nDURATION:PT90M\nEND:VEVENT\nEND:VCALENDAR'), '2');
    expect(utc?.cancelled).toBe(true);
    expect(utc?.end).toBe(Date.UTC(2026, 10, 17, 15, 30));
    const iana = parseInvite(CRLF('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:b\nDTSTART;TZID=Asia/Dubai:20261117T180000\nDTEND;TZID=Asia/Dubai:20261117T190000\nEND:VEVENT\nEND:VCALENDAR'), '2');
    expect(iana?.start).toBe(Date.UTC(2026, 10, 17, 14));
    expect(iana?.method).toBe('PUBLISH');
    const day = parseInvite(CRLF('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:c\nDTSTART;VALUE=DATE:20261117\nDTEND;VALUE=DATE:20261119\nEND:VEVENT\nEND:VCALENDAR'), '2');
    expect(day?.allDay).toBe(true);
    expect(day?.startDay).toBe('2026-11-17');
    expect(day?.endDay).toBe('2026-11-18');
  });

  it('is null for garbage, no VEVENT, no UID or no start', () => {
    expect(parseInvite('hello', '1')).toBeNull();
    expect(parseInvite(CRLF('BEGIN:VCALENDAR\nEND:VCALENDAR'), '1')).toBeNull();
    expect(parseInvite(CRLF('BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20261117T140000Z\nEND:VEVENT\nEND:VCALENDAR'), '1')).toBeNull();
    expect(parseInvite(CRLF('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:x\nEND:VEVENT\nEND:VCALENDAR'), '1')).toBeNull();
  });

  it('does not take a VALARM TRIGGER or a second VEVENT for the invitation', () => {
    const src = CRLF('BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:one\nSUMMARY:First\nDTSTART:20261117T140000Z\nBEGIN:VALARM\nSUMMARY:alarm\nEND:VALARM\nEND:VEVENT\nBEGIN:VEVENT\nUID:two\nSUMMARY:Second\nDTSTART:20261118T140000Z\nEND:VEVENT\nEND:VCALENDAR');
    const r = parseInvite(src, '1');
    expect(r?.uid).toBe('one');
    expect(r?.title).toBe('First');
  });
});

describe('Windows zones', () => {
  it('maps the common names', () => {
    expect(windowsToIana('Russian Standard Time')).toBe('Europe/Moscow');
    expect(windowsToIana('Arabian Standard Time')).toBe('Asia/Dubai');
    expect(windowsToIana('arabian standard time')).toBe('Asia/Dubai');
    expect(windowsToIana('Nope')).toBeUndefined();
  });
  it('every mapped zone is known to Intl', () => {
    for (const name of ['Russian Standard Time', 'Arabian Standard Time', 'India Standard Time', 'Pacific Standard Time', 'W. Europe Standard Time', 'Turkey Standard Time']) {
      const z = windowsToIana(name);
      expect(z && new Intl.DateTimeFormat('en', { timeZone: z }).format(0)).toBeTruthy();
    }
  });
  it('wallToInstant follows daylight saving', () => {
    expect(wallToInstant(2026, 7, 1, 9, 0, 0, 'America/New_York')).toBe(Date.UTC(2026, 6, 1, 13));
    expect(wallToInstant(2026, 12, 1, 9, 0, 0, 'America/New_York')).toBe(Date.UTC(2026, 11, 1, 14));
  });
});

describe('calendar parts', () => {
  it('are recognised by MIME type or .ics name, not by name alone for others', () => {
    expect(isCalendarPart('text/calendar')).toBe(true);
    expect(isCalendarPart('text/calendar; method=REQUEST; charset="utf-8"')).toBe(true);
    expect(isCalendarPart('application/ics')).toBe(true);
    expect(isCalendarPart('application/octet-stream', 'meeting.ics')).toBe(true);
    expect(isCalendarPart('application/pdf', 'a.pdf')).toBe(false);
    expect(isCalendarPart('text/plain')).toBe(false);
  });

  it('a nameless text/calendar part is invite.ics, never attachment-1', async () => {
    const b64 = Buffer.from(OUTLOOK).toString('base64').replace(/(.{76})/g, '$1\r\n');
    const raw = [
      'From: p.ivanov@corp.example',
      'To: anna@corp.example',
      'Subject: Invitation: Release sync',
      'MIME-Version: 1.0',
      'Content-Type: multipart/alternative; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'Meeting',
      '--b1',
      'Content-Type: text/calendar; charset="utf-8"; method="REQUEST"',
      'Content-Transfer-Encoding: base64',
      '',
      b64,
      '--b1--',
      '',
    ].join('\r\n');
    const parsed = await parseBody(Buffer.from(raw));
    expect(parsed.attachments).toHaveLength(1);
    const att = parsed.attachments[0];
    expect(att?.name).toBe(INVITE_FILE_NAME);
    expect(att?.mime).toMatch(/^text\/calendar/);
    const inv = findInvite(parsed.attachments.map((a) => ({ id: a.id, mime: a.mime, name: a.name, data: a.data })));
    expect(inv?.title).toBe('Release sync');
    expect(inv?.attachmentId).toBe(att?.id);
  });

  it('a custom Outlook zone follows its STANDARD/DAYLIGHT RRULEs (summer +2, winter +1)', () => {
    const vtz = (dt: string): string =>
      CRLF(`
BEGIN:VCALENDAR
BEGIN:VTIMEZONE
TZID:(UTC+01:00) Amsterdam\\, Berlin\\, Bern\\, Rome\\, Stockholm\\, Vienna
BEGIN:STANDARD
DTSTART:16010101T030000
TZOFFSETFROM:+0200
TZOFFSETTO:+0100
RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=10
END:STANDARD
BEGIN:DAYLIGHT
DTSTART:16010101T020000
TZOFFSETFROM:+0100
TZOFFSETTO:+0200
RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=-1SU;BYMONTH=3
END:DAYLIGHT
END:VTIMEZONE
BEGIN:VEVENT
UID:x
DTSTART;TZID="(UTC+01:00) Amsterdam\\, Berlin\\, Bern\\, Rome\\, Stockholm\\, Vienna":${dt}
END:VEVENT
END:VCALENDAR`);
    expect(parseInvite(vtz('20260715T100000'), '1')?.start).toBe(Date.UTC(2026, 6, 15, 8));
    expect(parseInvite(vtz('20261117T100000'), '1')?.start).toBe(Date.UTC(2026, 10, 17, 9));
    expect(parseInvite(vtz('20260215T100000'), '1')?.start).toBe(Date.UTC(2026, 1, 15, 9));
    // 2026: DST from Sun 29 March, standard again from Sun 25 October.
    expect(parseInvite(vtz('20260329T120000'), '1')?.start).toBe(Date.UTC(2026, 2, 29, 10));
    expect(parseInvite(vtz('20261025T120000'), '1')?.start).toBe(Date.UTC(2026, 9, 25, 11));
  });

  it('unfolds on bytes: a fold inside a multi-byte character survives', () => {
    const enc = new TextEncoder();
    const head = enc.encode('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:u\r\nDTSTART:20261117T140000Z\r\nSUMMARY:Пла');
    const tail = enc.encode('н\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n');
    // «н» is D0 BD: cut between its two bytes.
    const data = new Uint8Array([...head, tail[0] as number, 13, 10, 32, ...tail.subarray(1)]);
    expect(findInvite([{ id: '0', mime: 'text/calendar', name: INVITE_FILE_NAME, data }])?.title).toBe('План');
  });

  it('does not read an oversized calendar part', () => {
    const big = new TextEncoder().encode(OUTLOOK + 'X'.repeat(INVITE_MAX_BYTES));
    expect(findInvite([{ id: '0', mime: 'text/calendar', name: INVITE_FILE_NAME, data: big }])).toBeNull();
  });

  it('an unreadable calendar part gives no invite (stays a downloadable invite.ics)', () => {
    const data = new TextEncoder().encode('not an icalendar');
    expect(findInvite([{ id: '0', mime: 'text/calendar', name: INVITE_FILE_NAME, data }])).toBeNull();
    expect(findInvite([{ id: '0', mime: 'text/calendar', name: INVITE_FILE_NAME, data: null }])).toBeNull();
  });
});

describe('inviteCalendarState (UID match / needs update)', () => {
  const ev = { title: 'Sync', description: 'Room 1', startsAt: 1000, endsAt: 4600, allDay: false };
  it('adds when no event has the UID', () => {
    expect(inviteCalendarState(undefined, ev, 0)).toBe('add');
  });
  it('is already there when the stored event matches', () => {
    expect(inviteCalendarState(ev, { ...ev }, 0)).toBe('already');
    expect(inviteCalendarState({ ...ev, description: 'Room 1\n' }, ev, 3)).toBe('already');
    // The server trims the title it stores.
    expect(inviteCalendarState(ev, { ...ev, title: 'Sync ' }, 0)).toBe('already');
  });
  it('offers an update when the title, time, place or kind changed', () => {
    expect(inviteCalendarState(ev, { ...ev, startsAt: 2000 }, 1)).toBe('update');
    expect(inviteCalendarState(ev, { ...ev, endsAt: 5000 }, 1)).toBe('update');
    expect(inviteCalendarState(ev, { ...ev, title: 'Sync 2' }, 1)).toBe('update');
    expect(inviteCalendarState(ev, { ...ev, description: 'Room 2' }, 1)).toBe('update');
    expect(inviteCalendarState(ev, { ...ev, allDay: true }, 1)).toBe('update');
  });
  it('never rolls back to an older or the same SEQUENCE already applied here', () => {
    expect(inviteCalendarState(ev, { ...ev, startsAt: 2000 }, 1, 2)).toBe('already');
    expect(inviteCalendarState(ev, { ...ev, startsAt: 2000 }, 2, 2)).toBe('already');
    expect(inviteCalendarState(ev, { ...ev, startsAt: 2000 }, 3, 2)).toBe('update');
  });
});
