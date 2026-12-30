package conversations

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

const (
	// A conversation with less speech or fewer words gets no summary (ADR-0181 §5.4).
	minSummarySpeech = 30 * time.Second
	minSummaryWords  = 20
	// summaryLease: a summary job comes back to the queue after this (a crashed replica).
	summaryLease = 5 * time.Minute
	// summaryAttempts: a failing LLM call is tried this many times, then the conversation is
	// failed (its transcript stays).
	summaryAttempts = 5
	// summaryEditDelay: hiding a remark or bringing one back resets the summary; the changes of
	// this long after the first go into one new summary (one LLM call; ADR-0200 §7).
	summaryEditDelay = 10 * time.Minute
	// maxSummaryInput bounds the transcript sent to the LLM (runes): a 3 h conversation is
	// cut to its beginning rather than refused by the model's context.
	maxSummaryInput = 120_000
	// Labels of authors without a name of their own (ADR-0170 §9: a raw number is never shown).
	phoneLabel   = "Абонент по телефону"
	deletedLabel = "Удалённый аккаунт"
	unknownLabel = "Участник"
)

// SummaryPrompt is the system prompt of a conversation summary.
const SummaryPrompt = `Ты получаешь расшифровку рабочего разговора в голосовой комнате команды: строки вида «[чч:мм] Имя: текст».
Распознавание речи бывает с ошибками — восстанавливай смысл по контексту, не выдумывай фактов.
Напиши краткое саммари на русском языке:
1. Одной-двумя фразами — о чём был разговор.
2. Ключевые моменты и принятые решения — списком.
3. Задачи и договорённости — списком «кто — что — срок», если они прозвучали.
Без вступлений и без Markdown-заголовков; если разговор бессодержательный, так и напиши одной строкой.`

// Transcripts runs the conversation pipeline after recognition (ADR-0181 §5.4): conversations
// whose phrases are all recognized get their transcript (transcript_text) and go to summarizing
// — or straight to done when they are too short or nothing writes summaries — and due summary
// jobs are run. Any replica; the summary jobs are leased.
func (s *Service) Transcripts(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	ready, err := s.db.Q.CrrTranscribed(ctx, 20)
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: transcribed conversations", "err", err)
		}
		return
	}
	for _, c := range ready {
		if err := s.assemble(ctx, c); err != nil {
			slog.WarnContext(ctx, "crr: transcript", "conversation", c.ID, "err", err)
		}
	}
	if s.Summarize == nil {
		return
	}
	jobs, err := db.GuardValue(ctx, s.db, func(q *sqlc.Queries) ([]sqlc.CrrConversation, error) {
		return q.CrrClaimSummaries(ctx, sqlc.CrrClaimSummariesParams{LeaseSeconds: summaryLease.Seconds(), Lim: 4})
	})
	if err != nil {
		if ctx.Err() == nil {
			slog.WarnContext(ctx, "crr: claim summaries", "err", err)
		}
		return
	}
	for _, c := range jobs {
		s.summarize(ctx, c)
	}
}

// line is one remark of a transcript.
type line struct {
	at   time.Time
	name string
	text string
}

// Transcript renders remarks as «[hh:mm] Name: text» lines in zone.
func Transcript(lines []line, zone *time.Location) string {
	var b strings.Builder
	for _, l := range lines {
		fmt.Fprintf(&b, "[%s] %s: %s\n", l.at.In(zone).Format("15:04"), l.name, l.text)
	}
	return strings.TrimSuffix(b.String(), "\n")
}

// assembled is a conversation's transcript made from its phrases.
type assembled struct {
	text    string // without hidden remarks (ADR-0200 §7)
	words   int    // of text
	shown   int64  // ms of the remarks that are not hidden
	speech  int64  // ms of all of them: the phrases recognized as empty are no speech
	keep    bool   // CrrDropEmptyConversation would keep the conversation
	empties []emptyPhrase
}

// render makes the transcript of phrases (in their order) with the current labels of their authors.
func (s *Service) render(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, phrases []sqlc.CrrPhrase) (assembled, error) {
	var out assembled
	names, err := authorNames(ctx, q, ws, phrases)
	if err != nil {
		return out, err
	}
	var lines []line
	for _, p := range phrases {
		if blank(p) {
			// Left over: its deletion after recognition failed (or an older pod stored it).
			out.empties = append(out.empties, emptyPhrase{id: p.ID, started: p.StartedAt, key: p.BlobKey})
			continue
		}
		out.speech += int64(p.DurationMs)
		// The condition of CrrDropEmptyConversation, phrase by phrase: a conversation it would
		// keep must be assembled here, or it stays in transcribing for good (a skipped phrase
		// keeps the text of a suspect first answer; a failed one may well be speech).
		empty := p.Text == nil || strings.TrimSpace(*p.Text) == ""
		out.keep = out.keep || p.AsrStatus != "skipped" || !empty
		if p.HiddenAt != nil { // it keeps its conversation, its text goes nowhere
			continue
		}
		out.shown += int64(p.DurationMs)
		if p.AsrStatus != "done" {
			continue
		}
		name := unknownLabel
		switch {
		case p.AuthorKind == "sip":
			name = phoneLabel
		case p.AuthorUserID != nil && names[*p.AuthorUserID] != "":
			name = names[*p.AuthorUserID]
		case p.AuthorUserID == nil:
			name = deletedLabel // the account was deleted (author_user_id SET NULL)
		}
		text := strings.TrimSpace(*p.Text)
		out.words += len(strings.Fields(text))
		lines = append(lines, line{at: p.StartedAt, name: name, text: text})
	}
	out.text = Transcript(lines, s.cfg.Zone)
	return out, nil
}

// summarized reports whether a conversation with this transcript gets a summary.
func (s *Service) summarized(a assembled) bool {
	return s.Summarize != nil && time.Duration(a.shown)*time.Millisecond >= minSummarySpeech && a.words >= minSummaryWords
}

// assemble makes the transcript of a recognized conversation. The phrases are read and the
// transcript is stored under the conversation's row lock: a remark hidden meanwhile (hidden.go
// takes the same lock) is either left out here or rebuilds the transcript after.
func (s *Service) assemble(ctx context.Context, c sqlc.CrrConversation) error {
	var a assembled
	status := "summarizing"
	err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if _, err := q.CrrLockConversation(ctx, c.ID); err != nil {
			return err
		}
		phrases, err := q.CrrConversationPhrases(ctx, c.ID)
		if err != nil {
			return err
		}
		if a, err = s.render(ctx, q, c.WorkspaceID, phrases); err != nil || !a.keep {
			return err
		}
		if !s.summarized(a) {
			status = "done"
		}
		return q.CrrSetTranscript(ctx, sqlc.CrrSetTranscriptParams{TranscriptText: &a.text, Status: status, SpeechMs: a.speech, ID: c.ID})
	})
	if db.IsNotFound(err) {
		return nil // deleted meanwhile
	}
	if err != nil {
		return err
	}
	if !a.keep { // the purge takes the leftovers' audio with the conversation
		_, err := s.dropEmpty(ctx, c)
		return err
	}
	if len(a.empties) > 0 {
		if _, err := s.deleteEmpty(ctx, a.empties); err != nil {
			slog.WarnContext(ctx, "crr: delete empty phrases", "conversation", c.ID, "err", err) // the next assembly or the backfill
		}
	}
	if status == "done" {
		metricSummaries.WithLabelValues("short").Inc()
		s.Notify(ctx, c.ID)
	}
	return nil
}

// dropEmpty deletes a recognized conversation in which nobody said a word (ADR-0181, notes of
// 2026-12-09 and 2026-12-16): silence the recorder took for speech must not show up in
// «Переговоры», in search or for the agents. Like a person's deletion it is marked first (no read
// sees it from that commit on) and then purged; who saw it open gets the deletion event. A phrase
// that failed recognition keeps the conversation (its audio may well be speech). false: it was
// kept (a late phrase came, or it has a word).
func (s *Service) dropEmpty(ctx context.Context, c sqlc.CrrConversation) (bool, error) {
	full, partial, herr := s.hearers(ctx, c.ID)
	if herr != nil {
		slog.WarnContext(ctx, "crr: conversation event audience", "conversation", c.ID, "err", herr)
	}
	var n int64
	if err := s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if err := q.CrrLockRoom(ctx, c.RoomID); err != nil { // the intake's lock: no phrase attaches meanwhile
			return err
		}
		var err error
		n, err = q.CrrDropEmptyConversation(ctx, c.ID)
		return err
	}); err != nil || n == 0 { // n == 0: a late phrase came, the conversation goes through again
		return false, err
	}
	metricConversations.WithLabelValues("empty").Inc()
	// No journal entry (not a person's action): this line is the only trace of the deletion.
	slog.InfoContext(ctx, "crr: empty conversation dropped", "conversation", c.ID, "workspace", c.WorkspaceID, "room", c.RoomID,
		"started_at", c.StartedAt, "speech_ms", c.SpeechMs)
	s.NotifyDeleted(ctx, c, append(full, partial...))
	s.Purge(ctx, []uuid.UUID{c.ID})
	return true, nil
}

// authorNames labels the authors of a transcript: the nickname in the workspace, else the display
// name; a deleted account — deletedLabel.
func authorNames(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, phrases []sqlc.CrrPhrase) (map[uuid.UUID]string, error) {
	seen := map[uuid.UUID]bool{}
	var ids []uuid.UUID
	for _, p := range phrases {
		if p.AuthorUserID != nil && !seen[*p.AuthorUserID] {
			seen[*p.AuthorUserID] = true
			ids = append(ids, *p.AuthorUserID)
		}
	}
	return Names(ctx, q, ws, ids)
}

// Names are the labels of people in workspace ws as transcripts name them (ADR-0170 §9): the
// nickname in the workspace, else the display name; a deleted account — deletedLabel. An id
// without a user is missing (the caller says unknownLabel).
func Names(ctx context.Context, q *sqlc.Queries, ws uuid.UUID, ids []uuid.UUID) (map[uuid.UUID]string, error) {
	out := make(map[uuid.UUID]string, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := q.CrrAuthorNames(ctx, sqlc.CrrAuthorNamesParams{WorkspaceID: ws, Ids: ids})
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		switch {
		case r.Deleted:
			out[r.ID] = deletedLabel
		case strings.TrimSpace(r.Nickname) != "":
			out[r.ID] = strings.TrimSpace(r.Nickname)
		default:
			out[r.ID] = strings.TrimSpace(r.DisplayName)
		}
	}
	return out, nil
}

// summarize runs one claimed job. Its outcome counts only while the job is still the one claimed
// (c.NextAt, the lease): the transcript may have changed since — a remark hidden while the model
// was reading it must not come back in the summary.
func (s *Service) summarize(ctx context.Context, c sqlc.CrrConversation) {
	text := ""
	if c.TranscriptText != nil {
		text = *c.TranscriptText
	}
	if utf8.RuneCountInString(text) > maxSummaryInput {
		text = string([]rune(text)[:maxSummaryInput]) + "\n[…расшифровка обрезана…]"
	}
	out, model, err := s.Summarize(ctx, c.WorkspaceID, SummaryPrompt, text)
	done := func(status string, summary, model *string) {
		var stored int64
		if err := s.write(ctx, func(q *sqlc.Queries) (err error) {
			stored, err = q.CrrSummaryDone(ctx, sqlc.CrrSummaryDoneParams{Status: status, Summary: summary, SummaryModel: model, ID: c.ID, Lease: c.NextAt})
			return err
		}); err != nil {
			slog.WarnContext(ctx, "crr: store summary", "conversation", c.ID, "err", err)
			return
		}
		if stored == 0 {
			return // the transcript changed meanwhile: a new job
		}
		s.Notify(ctx, c.ID)
	}
	switch {
	case err == nil && strings.TrimSpace(out) != "":
		metricSummaries.WithLabelValues("ok").Inc()
		done("done", ptr(strings.TrimSpace(out)), ptr(model))
	case errors.Is(err, ErrNoAI):
		metricSummaries.WithLabelValues("no_ai").Inc()
		done("done", nil, nil)
	case c.Attempts >= summaryAttempts:
		metricSummaries.WithLabelValues("failed").Inc()
		slog.WarnContext(ctx, "crr: summary failed for good", "conversation", c.ID, "attempts", c.Attempts, "err", err)
		done("failed", nil, nil)
	default:
		metricSummaries.WithLabelValues("retry").Inc()
		next := time.Now().Add(time.Minute << min(c.Attempts, 6))
		if err := s.write(ctx, func(q *sqlc.Queries) error {
			return q.CrrSummaryRetry(ctx, sqlc.CrrSummaryRetryParams{NextAt: &next, ID: c.ID, Lease: c.NextAt})
		}); err != nil {
			slog.WarnContext(ctx, "crr: summary retry", "conversation", c.ID, "err", err)
		}
	}
}

func ptr[T any](v T) *T { return &v }
