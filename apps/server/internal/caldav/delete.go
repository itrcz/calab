package caldav

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
)

// Deleting my imported event from my CalDAV calendar (ADR-0045 amendment 1). Only the account's
// own user (the route is /me and the event is looked up among their rows by uid, start and
// href); the href must be inside the chosen calendar. The provider decides about the attendees:
// an organizer's delete sends the cancellation from their calendar (RFC 6638 implicit
// scheduling), an attendee's removes it only from theirs.

// Reasons of the delete's errors (ApiError.reason).
const (
	ReasonEventChanged     = "EVENT_CHANGED"
	ReasonCalendarReadOnly = "CALENDAR_READ_ONLY"
	// ReasonCalendarAuth: the provider refused the saved credentials on a write and on the
	// calendar itself. Never the field "password": that field's text is the connect form's (CBF-206).
	ReasonCalendarAuth = "CALENDAR_AUTH"
	// ReasonCalendarRefused: the provider answered 401 to the write of an object while the same
	// credentials still read the calendar and the object is as imported: it refuses this change
	// (CBF-206), the password is fine.
	ReasonCalendarRefused = "CALENDAR_REFUSED"
)

// ErrRefused is the provider's refusal of a write that a check of the credentials does not explain.
var ErrRefused = errors.New("caldav: the calendar refused the change")

func errChanged() error {
	return httpx.Conflict("the event changed in the calendar: reload").WithDetails(ReasonEventChanged, 0, 0)
}

func errCalendarAuth() error {
	return httpx.Validation("calendar", "the calendar did not accept the saved username and password: connect it again").WithDetails(ReasonCalendarAuth, 0, 0)
}

// Kinds of a write, for the log of a refusal.
const (
	kindSeries    = "series"          // DELETE of the whole object
	kindExdate    = "master-exdate"   // PUT of the master with an EXDATE
	kindOverride  = "override"        // PUT of the object without a changed occurrence (+ EXDATE)
	kindLone      = "override-object" // a changed occurrence in its own object (+ EXDATE of the master's)
	kindLastEvent = "whole-object"    // the occurrence was all of the object: DELETE
)

// deleteExternal: DELETE /api/me/external-events {uid, href, start, scope}.
func (s *Service) deleteExternal(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	me, err := s.paidPerson(r)
	if err != nil {
		return err
	}
	var req v1.DeleteExternalEventRequest
	if err := httpx.Decode(w, r, &req); err != nil {
		return err
	}
	scope := req.GetScope()
	switch {
	case req.GetUid() == "" || len(req.GetUid()) > 64:
		return httpx.Validation("uid", "the event's uid is required")
	case req.GetHref() == "" || len(req.GetHref()) > maxURL:
		return httpx.Validation("href", "the event's href is required")
	case req.GetStart() == nil || !req.GetStart().IsValid():
		return httpx.Validation("start", "the occurrence's start is required")
	case scope != v1.ExternalDeleteScope_EXTERNAL_DELETE_SCOPE_THIS && scope != v1.ExternalDeleteScope_EXTERNAL_DELETE_SCOPE_SERIES:
		return httpx.Validation("scope", "THIS or SERIES")
	}
	if s.DeleteLimit != nil {
		if err := s.DeleteLimit.Take(ctx, me.String()); err != nil {
			return err
		}
	}
	acc, row, cr, err := s.myExternal(ctx, me, req.GetUid(), req.GetHref(), req.GetStart().AsTime())
	if err != nil {
		return err
	}
	series := scope == v1.ExternalDeleteScope_EXTERNAL_DELETE_SCOPE_SERIES || !row.Recurring
	kind := kindSeries
	if !series {
		var whole bool
		if whole, kind, err = s.deleteOccurrence(ctx, me, *acc.CalendarHref, row, cr); err == nil && whole {
			series = true
		}
	} else {
		err = s.dav.DeleteIf(ctx, row.Href, cr, row.Etag)
	}
	if err != nil {
		return s.writeError(ctx, me, s.refused(ctx, acc, cr, row, kind, err))
	}
	err = db.GuardExec(ctx, s.db, func(guarded *sqlc.Queries) error {
		if series {
			_, err := guarded.DeleteMyExternalSeries(ctx, sqlc.DeleteMyExternalSeriesParams{UserID: me, Uid: row.Uid})
			return err
		}
		_, err := guarded.DeleteMyExternalOccurrence(ctx, sqlc.DeleteMyExternalOccurrenceParams{UserID: me, Uid: row.Uid, StartsAt: row.StartsAt})
		return err
	})
	if err != nil {
		return err
	}
	httpx.NoContent(w)
	return nil
}

// deleteOccurrence removes one occurrence of a series: the object read again (it must still be
// the imported version), the occurrence excluded (an EXDATE of the master, its changed VEVENT
// dropped), written back with If-Match. A changed occurrence stored without its master (its own
// object) is deleted and the master's occurrence it replaced gets the EXDATE in the master's
// object. A write that meets a new ETag (412) is tried once more if the event itself did not
// change (a server that restamps or touches other parts of the object). whole: nothing would be
// left of the object, so it was deleted; kind: what was written (for the log of a refusal).
func (s *Service) deleteOccurrence(ctx context.Context, user uuid.UUID, cal string, row sqlc.ExternalBusy, cr creds) (whole bool, kind string, err error) {
	zone := s.zoneOf(ctx, user)
	kind = kindExdate
	var first Object
	for attempt := 0; ; attempt++ {
		obj, err := s.dav.Get(ctx, row.Href, cr)
		if err != nil {
			return false, kind, err
		}
		etag := row.Etag // always the ETag of the import (never empty here): the If-Match of the write
		if attempt == 0 {
			if obj.ETag != "" && !sameETag(obj.ETag, row.Etag) {
				return false, kind, ErrChanged
			}
		} else {
			if obj.ETag == "" || eventText(obj.Data, row.Uid) != eventText(first.Data, row.Uid) {
				return false, kind, ErrChanged
			}
			etag = obj.ETag
		}
		recur, lone := loneOverride(obj.Data, row.Uid, row.StartsAt, zone)
		data, whole, err := excludeOccurrence(obj.Data, row.Uid, row.StartsAt, zone)
		if errors.Is(err, errNoOccurrence) {
			return false, kind, ErrChanged
		}
		if err != nil {
			return false, kind, err
		}
		switch {
		case lone:
			kind = kindLone
		case whole:
			kind = kindLastEvent
		case hasOverride(obj.Data, row.Uid, row.StartsAt, zone):
			kind = kindOverride
		}
		if lone && attempt == 0 {
			// The master's occurrence at the original time, else it shows again once this is gone.
			if err := s.excludeInMaster(ctx, cal, row, cr, recur, zone); err != nil {
				return false, kind, err
			}
		}
		if whole {
			err = s.dav.DeleteIf(ctx, row.Href, cr, etag)
		} else {
			err = s.dav.PutIf(ctx, row.Href, cr, data, etag)
		}
		if errors.Is(err, ErrChanged) && attempt == 0 && obj.ETag != "" {
			first = obj
			continue
		}
		return whole, kind, err
	}
}

// hasOverride: the occurrence at start is a changed occurrence (RECURRENCE-ID) in the object.
func hasOverride(data, uid string, start time.Time, fallback *time.Location) bool {
	for _, ev := range parseEvents(data, fallback) {
		if uidHash(ev.uid) == uid && ev.recurrenceID != nil && ev.start.t.Equal(start) {
			return true
		}
	}
	return false
}

// excludeInMaster adds the EXDATE of recur to the master of the event in another object of the
// calendar (found by the import's query around that time). No master there, or no such
// occurrence of it: nothing to do.
func (s *Service) excludeInMaster(ctx context.Context, cal string, row sqlc.ExternalBusy, cr creds, recur time.Time, zone *time.Location) error {
	objs, err := s.dav.Query(ctx, cal, cr, recur.Add(-24*time.Hour), recur.Add(24*time.Hour))
	if err != nil {
		return err
	}
	for _, o := range objs {
		if o.Href == row.Href || o.ETag == "" || !InCalendar(o.Href, cal) {
			continue
		}
		if _, master := hasEvent(o.Data, row.Uid, zone); !master {
			continue
		}
		data, whole, err := excludeOccurrence(o.Data, row.Uid, recur, zone)
		switch {
		case errors.Is(err, errNoOccurrence):
			return nil // excluded already
		case err != nil:
			return err
		case whole:
			return nil // not a series: the override's own object is all there is to delete
		}
		return s.dav.PutIf(ctx, o.Href, cr, data, o.ETag)
	}
	return nil
}

// myExternal is my imported occurrence (uid, start, href) with the account's credentials. The
// target is the stored row's href, never the client's: it must still be an object of the chosen
// calendar (same origin, right inside it), and every write is conditional (If-Match).
func (s *Service) myExternal(ctx context.Context, me uuid.UUID, uid, href string, start time.Time) (sqlc.CaldavAccount, sqlc.ExternalBusy, creds, error) {
	var none sqlc.ExternalBusy
	acc, err := s.db.Q.GetCalDavAccount(ctx, me)
	if db.IsNotFound(err) {
		return acc, none, creds{}, httpx.NotFound("external event")
	}
	if err != nil {
		return acc, none, creds{}, err
	}
	row, err := s.db.Q.GetMyExternalEvent(ctx, sqlc.GetMyExternalEventParams{UserID: me, Uid: uid, StartsAt: start, Href: href})
	if db.IsNotFound(err) || (err == nil && (acc.CalendarHref == nil || row.Etag == "" || !InCalendar(row.Href, *acc.CalendarHref))) {
		return acc, none, creds{}, httpx.NotFound("external event")
	}
	if err != nil {
		return acc, none, creds{}, err
	}
	cr, err := s.open(acc)
	if err != nil {
		return acc, none, creds{}, errCalendarAuth()
	}
	return acc, row, cr, nil
}

// refused explains a 401 of a write (CBF-206). Providers answer 401, not 403, to writes they do
// not allow (an attendee's copy, a series they will not rewrite) and, some, to an href they no
// longer have; only a calendar that refuses the credentials too is a password problem. The check
// is the import's own request (the calendar-query REPORT around the occurrence) with the same
// credentials: 401 → the password (ErrAuth); the event elsewhere or with a new ETag → ErrChanged
// (imported again, the client reloads); the event as imported → ErrRefused. Every refusal of a
// write is logged with the provider's host, method, status, the start of its answer and the kind
// of the write (never the credentials), so the provider shows in the logs.
func (s *Service) refused(ctx context.Context, acc sqlc.CaldavAccount, cr creds, row sqlc.ExternalBusy, kind string, err error) error {
	var re *RefusedError
	if !errors.As(err, &re) {
		return err
	}
	host := ""
	if u, e := url.Parse(row.Href); e == nil {
		host = u.Hostname()
	}
	log := slog.With("user_id", acc.UserID, "host", host, "method", re.Method, "status", re.Status, "body", re.Body, "kind", kind)
	if !errors.Is(err, ErrAuth) || acc.CalendarHref == nil {
		log.InfoContext(ctx, "caldav: the provider refused a write")
		return err
	}
	objs, qerr := s.dav.Query(ctx, *acc.CalendarHref, cr, row.StartsAt.Add(-24*time.Hour), row.EndsAt.Add(24*time.Hour))
	switch {
	case errors.Is(qerr, ErrAuth):
		log.InfoContext(ctx, "caldav: a write refused with 401, the calendar refuses the credentials too")
		return err
	case qerr != nil:
		log.WarnContext(ctx, "caldav: a write refused with 401, the calendar check failed", "err", qerr)
		return ErrRefused
	}
	zone := s.zoneOf(ctx, acc.UserID)
	moved := false
	for _, o := range objs {
		if found, _ := hasEvent(o.Data, row.Uid, zone); !found {
			continue
		}
		if o.Href != row.Href {
			moved = true
			continue
		}
		if sameETag(o.ETag, row.Etag) {
			log.WarnContext(ctx, "caldav: a write refused with 401 while the credentials read the calendar")
			return ErrRefused
		}
		log.InfoContext(ctx, "caldav: 401 on an object that changed in the calendar")
		return ErrChanged
	}
	log.InfoContext(ctx, "caldav: 401 on an object gone from its href", "moved", moved)
	return ErrChanged
}

// writeError maps a failure of the provider on a delete or an answer; a changed event is imported
// again (best effort), so the client's reload shows the calendar as it is.
func (s *Service) writeError(ctx context.Context, user uuid.UUID, err error) error {
	var se *StatusError
	var ue *url.Error // the provider unreachable (DNS, connect, TLS)
	switch {
	case errors.Is(err, ErrChanged):
		ictx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*requestTimeout)
		defer cancel()
		if _, e := s.Import(ictx, user); e != nil {
			slog.WarnContext(ctx, "caldav: import after a conflict", "user_id", user, "err", e)
		}
		return errChanged()
	case errors.Is(err, ErrReadOnly):
		return httpx.Validation("href", "the calendar is read-only").WithDetails(ReasonCalendarReadOnly, 0, 0)
	case errors.Is(err, ErrRefused):
		return httpx.Validation("href", "the calendar did not allow this change").WithDetails(ReasonCalendarRefused, 0, 0)
	case errors.Is(err, ErrAuth):
		return errCalendarAuth()
	case errors.As(err, &se), errors.As(err, &ue), errors.Is(err, ErrURL), errors.Is(err, ErrRedirect), errors.Is(err, ErrTooLarge), errors.Is(err, context.DeadlineExceeded):
		slog.InfoContext(ctx, "caldav: write failed", "user_id", user, "err", err)
		return httpx.Unavailable(err)
	}
	return err
}

// zoneOf is the user's zone (the zone of floating times and dates of their calendar); UTC by default.
func (s *Service) zoneOf(ctx context.Context, user uuid.UUID) *time.Location {
	if u, err := s.db.Q.GetUser(ctx, user); err == nil && u.Timezone != nil {
		if l, err := time.LoadLocation(*u.Timezone); err == nil {
			return l
		}
	}
	return time.UTC
}
