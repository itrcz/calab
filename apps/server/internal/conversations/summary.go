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
	// maxEmptyDrop: a conversation recognized as silence is dropped only up to this much audio
	// (all its phrases), unless it has a single author (one open mic and keyboard noise: nobody
	// to talk to, so no speech to lose). A longer multi-author one is kept, audio and all: a
	// recognizer that answers empty text for real speech must not delete conversations for good.
	maxEmptyDrop = 60 * time.Second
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

func (s *Service) assemble(ctx context.Context, c sqlc.CrrConversation) error {
	phrases, err := s.db.Q.CrrConversationPhrases(ctx, c.ID)
	if err != nil {
		return err
	}
	names, err := s.names(ctx, c.WorkspaceID, phrases)
	if err != nil {
		return err
	}
	var lines []line
	words, keep := 0, false
	authors := map[string]struct{}{}
	var speech, total int64 // speech: without the phrases recognized as empty (silence the recorder took for speech)
	for _, p := range phrases {
		total += int64(p.DurationMs)
		authors[authorKey(p)] = struct{}{}
		empty := p.Text == nil || strings.TrimSpace(*p.Text) == ""
		if p.AsrStatus != "done" || !empty {
			speech += int64(p.DurationMs)
		}
		// The condition of CrrDropEmptyConversation, phrase by phrase: a conversation it would
		// keep must be assembled here, or it stays in transcribing for good (a skipped phrase
		// keeps the text of a suspect first answer).
		keep = keep || (p.AsrStatus != "done" && p.AsrStatus != "skipped") || !empty
		if p.AsrStatus != "done" || empty {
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
		words += len(strings.Fields(text))
		lines = append(lines, line{at: p.StartedAt, name: name, text: text})
	}
	long := time.Duration(total)*time.Millisecond > maxEmptyDrop && len(authors) != 1
	switch {
	case !keep && !long:
		return s.dropEmpty(ctx, c)
	case !keep:
		// Too much audio to be silence the recorder took for speech: maybe the recognizer degraded.
		metricConversations.WithLabelValues("empty_kept").Inc()
		slog.WarnContext(ctx, "crr: conversation recognized as empty kept (long), check the recognizer", "conversation", c.ID,
			"workspace", c.WorkspaceID, "room", c.RoomID, "audio_ms", total, "phrases", len(phrases))
	}
	status := "summarizing"
	if s.Summarize == nil || time.Duration(speech)*time.Millisecond < minSummarySpeech || words < minSummaryWords {
		status = "done"
		metricSummaries.WithLabelValues("short").Inc()
	}
	err = s.write(ctx, func(q *sqlc.Queries) error {
		return q.CrrSetTranscript(ctx, sqlc.CrrSetTranscriptParams{TranscriptText: ptr(Transcript(lines, s.cfg.Zone)), Status: status,
			SpeechMs: speech, ID: c.ID})
	})
	if err == nil && status == "done" {
		s.Notify(ctx, c.ID)
	}
	return err
}

// authorKey tells the authors of a conversation's phrases apart for the single-author rule of
// maxEmptyDrop. A phrase without a user (a phone line, a deleted account: author_user_id SET
// NULL) is told apart by its track: two phone lines or two deleted accounts must not pass as
// one open mic. A reconnect of such an author then counts as two — the conversation falls back
// to the 60 s rule, which only keeps more.
func authorKey(p sqlc.CrrPhrase) string {
	if p.AuthorUserID != nil {
		return p.AuthorUserID.String()
	}
	return p.AuthorKind + "/" + p.TrackSid
}

// dropEmpty deletes a recognized conversation in which nobody said a word (ADR-0181, note of
// 2026-12-09): silence the recorder took for speech must not show up in «Переговоры», in search
// or for the agents. Like a person's deletion it is marked first (no read sees it from that
// commit on) and then purged; who saw it open gets the deletion event. A phrase that failed
// recognition keeps the conversation (its audio may well be speech).
func (s *Service) dropEmpty(ctx context.Context, c sqlc.CrrConversation) error {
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
		return err
	}
	metricConversations.WithLabelValues("empty").Inc()
	// No journal entry (not a person's action): this line is the only trace of the deletion.
	slog.InfoContext(ctx, "crr: empty conversation dropped", "conversation", c.ID, "workspace", c.WorkspaceID, "room", c.RoomID,
		"started_at", c.StartedAt, "speech_ms", c.SpeechMs)
	s.NotifyDeleted(ctx, c, append(full, partial...))
	s.Purge(ctx, []uuid.UUID{c.ID})
	return nil
}

// names labels the authors of a transcript: the nickname in the workspace, else the display
// name; a deleted account — deletedLabel.
func (s *Service) names(ctx context.Context, ws uuid.UUID, phrases []sqlc.CrrPhrase) (map[uuid.UUID]string, error) {
	seen := map[uuid.UUID]bool{}
	var ids []uuid.UUID
	for _, p := range phrases {
		if p.AuthorUserID != nil && !seen[*p.AuthorUserID] {
			seen[*p.AuthorUserID] = true
			ids = append(ids, *p.AuthorUserID)
		}
	}
	return Names(ctx, s.db.Q, ws, ids)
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
		if err := s.write(ctx, func(q *sqlc.Queries) error {
			return q.CrrSummaryDone(ctx, sqlc.CrrSummaryDoneParams{Status: status, Summary: summary, SummaryModel: model, ID: c.ID})
		}); err != nil {
			slog.WarnContext(ctx, "crr: store summary", "conversation", c.ID, "err", err)
			return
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
			return q.CrrSummaryRetry(ctx, sqlc.CrrSummaryRetryParams{NextAt: &next, ID: c.ID})
		}); err != nil {
			slog.WarnContext(ctx, "crr: summary retry", "conversation", c.ID, "err", err)
		}
	}
}

func ptr[T any](v T) *T { return &v }
