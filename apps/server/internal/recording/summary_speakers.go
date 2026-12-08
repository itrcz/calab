package recording

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/gptunnel"
)

// Speaker names in the summary (ADR-0170). A recording uploaded with defer_summary has its
// summary held in GPTunneL (status summarizing, speakers_wanted) until we send the speakers'
// labels or the hold expires (MEETING_SPEAKERS_WAIT_SEC, 30 min by default). The poll that sees
// speakers_wanted reads the transcript, runs the same match the result job runs later
// (matchRecording) and posts the labels; GPTunneL then summarizes with names.
//
// Invariant: the hold (30 min) outlasts our row lease (Lease, 15 min: a crashed worker gives the
// row back only then) + the poll interval while processing (≤ pollMax) + the match.

const (
	// pollMax: while a recording is processing it is polled at least this often (ADR-0170 §8;
	// was 5 min), so a held summary is released within a minute.
	pollMax = time.Minute
	// maxLabels and maxLabelRunes: GPTunneL's bounds of POST …/speakers (ADR-0170 §4).
	maxLabels     = 200
	maxLabelRunes = 64
	// phoneLabel names a caller whose number is not in the workspace's phone book: the number
	// itself never leaves (ADR-0170 §9, §12).
	phoneLabel = "Абонент по телефону"
)

// person is who a label belongs to: a user, or a phone caller by number.
type person struct {
	user  uuid.UUID
	phone string
}

func (p person) none() bool { return p.user == uuid.Nil && p.phone == "" }

// cleanLabel makes a name a valid label — one GPTunneL never refuses (a refused label would
// cost the whole recording its names): control characters and every space JavaScript's \s
// knows (U+FEFF included) become a space, other invisible format characters (Cf) go, except
// the joiners of emoji and scripts; spaces collapsed, at most maxLabelRunes runes ("" = no
// label).
func cleanLabel(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsControl(r) || unicode.IsSpace(r) || r == '\uFEFF':
			return ' '
		case r == '\u200C' || r == '\u200D':
			return r
		case unicode.Is(unicode.Cf, r):
			return -1
		}
		return r
	}, strings.ToValidUTF8(s, ""))
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > maxLabelRunes {
		s = strings.TrimSpace(string([]rune(s)[:maxLabelRunes]))
	}
	return s
}

// speakerLabels builds the body of POST …/speakers (ADR-0170 §4, §9) from the transcript (its
// remarks carry GPTunneL's original indexes, segment.src) and the match of the same remarks.
// people: the users' labels (nickname, else display name); contacts: phone number → contact
// name. A caller's raw number is never a label: a number without a contact is phoneLabel. Two
// different people with the same label: the later one (by first remark) gets « (2)».
func speakerLabels(segs []segment, out matchOutput, people map[uuid.UUID]string, contacts map[string]string) gptunnel.SpeakersRequest {
	req := gptunnel.SpeakersRequest{Labels: []string{}, Speakers: [][2]int{}, Remarks: [][2]int{}}
	ofNumber := func(n int) person {
		m, ok := out.Speakers[n]
		switch {
		case !ok:
			return person{}
		case m.User != uuid.Nil:
			return person{user: m.User}
		default:
			return person{phone: m.Name}
		}
	}
	ofRemark := func(i int) person {
		if i < len(out.Segments) && !out.Segments[i].none() {
			if m := out.Segments[i]; m.User != uuid.Nil {
				return person{user: m.User}
			}
			return person{phone: out.Segments[i].Name} // a line on the recorder's timeline
		}
		if sp := segs[i].Speaker; sp != nil {
			return ofNumber(*sp) // a caller named by the client-less rule: only their number names them
		}
		return person{}
	}
	idx := map[person]int{} // person → label index; -1 = no label
	used := map[string]bool{}
	label := func(p person) int {
		if p.none() {
			return -1
		}
		if k, ok := idx[p]; ok {
			return k
		}
		var base string
		if p.user != uuid.Nil {
			base = cleanLabel(people[p.user])
		} else {
			base = cleanLabel(contacts[p.phone])
			if base == "" {
				base = phoneLabel
			}
		}
		k := -1
		if base != "" && len(req.Labels) < maxLabels {
			l := base
			for n := 2; used[l]; n++ {
				suffix := fmt.Sprintf(" (%d)", n)
				r := []rune(base)
				l = strings.TrimSpace(string(r[:min(len(r), maxLabelRunes-utf8.RuneCountInString(suffix))])) + suffix
			}
			used[l] = true
			k = len(req.Labels)
			req.Labels = append(req.Labels, l)
		}
		idx[p] = k
		return k
	}
	remark := make([]int, len(segs))
	for i := range segs { // labels in the order people first speak
		remark[i] = label(ofRemark(i))
	}
	var nums []int
	for n := range out.Speakers {
		nums = append(nums, n)
	}
	slices.Sort(nums)
	// A number whose remark went to someone without a label (left the workspace, an empty name,
	// past the label cap) gets no number label: GPTunneL would put that label on the remark, while
	// our transcript shows someone else. Its labelled remarks go one by one instead.
	unlabelled := map[int]bool{}
	for i, sg := range segs {
		if sg.Speaker != nil && remark[i] < 0 {
			unlabelled[*sg.Speaker] = true
		}
	}
	byNum := map[int]int{}
	for _, n := range nums {
		if k := label(ofNumber(n)); k >= 0 && n >= 0 && n < 1000 && !unlabelled[n] {
			byNum[n] = k
			req.Speakers = append(req.Speakers, [2]int{n, k})
		}
	}
	for i, sg := range segs {
		k := remark[i]
		if k < 0 {
			continue // nobody: «Спикер N» (or no label) as GPTunneL resolves it anyway
		}
		if sg.Speaker != nil {
			if nk, ok := byNum[*sg.Speaker]; ok && nk == k {
				continue // as its number
			}
		}
		req.Remarks = append(req.Remarks, [2]int{sg.src, k})
	}
	return req
}

// summaryLabels reads the transcript GPTunneL holds and builds its labels (ADR-0170 §8).
func (s *Service) summaryLabels(ctx context.Context, rec sqlc.RoomRecording, token string) (gptunnel.SpeakersRequest, error) {
	_, raw, err := s.gpt.Transcript(ctx, token, rec.GptunnelID)
	if err != nil {
		return gptunnel.SpeakersRequest{}, err
	}
	segs := cleanTranscript(raw)
	out, ok, err := s.matchRecording(ctx, rec, segs)
	if err != nil {
		return gptunnel.SpeakersRequest{}, err // not «nobody»: try again at the next poll
	}
	if !ok {
		return gptunnel.SpeakersRequest{}, nil
	}
	var users []uuid.UUID
	var phones []string
	for _, m := range out.Speakers {
		if m.User != uuid.Nil {
			users = append(users, m.User)
		} else if m.Name != "" {
			phones = append(phones, m.Name)
		}
	}
	for _, m := range out.Segments {
		if m.User != uuid.Nil {
			users = append(users, m.User)
		} else if m.Name != "" {
			phones = append(phones, m.Name)
		}
	}
	people := map[uuid.UUID]string{}
	if len(users) > 0 {
		slices.SortFunc(users, func(a, b uuid.UUID) int { return strings.Compare(a.String(), b.String()) })
		rows, err := s.db.Q.ListMemberNames(ctx, sqlc.ListMemberNamesParams{WorkspaceID: rec.WorkspaceID, UserIds: slices.Compact(users)})
		if err != nil {
			return gptunnel.SpeakersRequest{}, err
		}
		for _, r := range rows {
			if name, ok := r.Name.(string); ok {
				people[r.UserID] = name
			}
		}
	}
	contacts := map[string]string{}
	if len(phones) > 0 {
		rows, err := s.db.Q.SipContactNumberOwners(ctx, sqlc.SipContactNumberOwnersParams{WorkspaceID: rec.WorkspaceID, Numbers: phones})
		if err != nil {
			return gptunnel.SpeakersRequest{}, err
		}
		for _, r := range rows {
			contacts[r.Number] = r.Name
		}
	}
	return speakerLabels(segs, out, people, contacts), nil
}

// sendSpeakers answers speakers_wanted of a processing recording (ADR-0170 §8): the labels, or
// empty ones when names are off. wait = too early (on-air reports may still come): poll again
// soon. failed = the recording ended for good (a revoked device). Any other failure is left to
// the next poll or GPTunneL's hold — never remoteError: a 404 of an older pod mid-rollout must
// not fail the recording.
func (s *Service) sendSpeakers(ctx context.Context, rec sqlc.RoomRecording, token string, sealed []byte) (wait, failed bool) {
	var req gptunnel.SpeakersRequest
	if !s.namesOff.Load() {
		if rec.StoppedAt != nil && s.Now().Before(rec.StoppedAt.Add(s.SpeakersAfterStop)) {
			return true, false // the last reports of the call are accepted a minute after the stop
		}
		var err error
		if req, err = s.summaryLabels(ctx, rec, token); err != nil {
			if ctx.Err() == nil {
				slog.WarnContext(ctx, "recording: speaker labels for the summary", "recording", rec.ID, "err", err)
			}
			return false, s.unauthorized(ctx, rec, sealed, err)
		}
	}
	err := s.postSpeakers(ctx, rec, token, req)
	if e, ok := gptunnel.AsError(err); ok && (e.Status == http.StatusBadRequest || e.Status == http.StatusRequestEntityTooLarge) {
		// GPTunneL does not take our labels: summarize with numbers now, once.
		slog.WarnContext(ctx, "recording: speaker labels refused, sending none", "recording", rec.ID, "err", err)
		err = s.postSpeakers(ctx, rec, token, gptunnel.SpeakersRequest{})
	}
	if err != nil && ctx.Err() == nil {
		slog.InfoContext(ctx, "recording: speaker labels not sent", "recording", rec.ID, "err", err)
		return false, s.unauthorized(ctx, rec, sealed, err)
	}
	return false, false
}

func (s *Service) postSpeakers(ctx context.Context, rec sqlc.RoomRecording, token string, req gptunnel.SpeakersRequest) error {
	_, err := s.gpt.Speakers(ctx, token, rec.GptunnelID, req)
	if err == nil {
		slog.InfoContext(ctx, "recording: speaker labels sent", "recording", rec.ID,
			"labels", len(req.Labels), "speakers", len(req.Speakers), "remarks", len(req.Remarks))
	}
	return err
}

// unauthorized handles a 401 as every GPTunneL call does: the device was revoked, the
// workspace is no longer connected, the recording failed. Other errors: false.
func (s *Service) unauthorized(ctx context.Context, rec sqlc.RoomRecording, sealed []byte, err error) bool {
	e, ok := gptunnel.AsError(err)
	if !ok || !e.Unauthorized() {
		return false
	}
	if _, rerr := db.GuardValue(ctx, s.db, func(guarded *sqlc.Queries) (int64, error) {
		return guarded.RevokeIntegration(ctx, sqlc.RevokeIntegrationParams{WorkspaceID: rec.WorkspaceID, Kind: kindGPTunnel, TokenEnc: sealed})
	}); rerr != nil {
		slog.WarnContext(ctx, "recording: forget a revoked device token", "workspace", rec.WorkspaceID, "err", rerr)
	}
	s.fail(ctx, rec, "device_revoked")
	return true
}
