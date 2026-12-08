package search

import (
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/timestamppb"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
)

func askHit(conv, room string, start time.Time, remarks ...*v1.ConversationRemark) *v1.ConversationSearchHit {
	return &v1.ConversationSearchHit{Conversation: &v1.Conversation{Id: conv, RoomId: room, StartedAt: timestamppb.New(start)}, Remarks: remarks}
}

func askRemarkAt(id, name, text string, at time.Time) *v1.ConversationRemark {
	return &v1.ConversationRemark{Id: id, Name: name, Text: text, StartedAt: timestamppb.New(at)}
}

// TestBuildAskContext (ADR-0186 §5): grouped by conversation in the order of the best hit, the
// remarks in time order and once each (chunks overlap), numbered from 1, times in the caller's zone;
// remarks without text are not sent.
func TestBuildAskContext(t *testing.T) {
	t0 := time.Date(2026, 12, 2, 7, 5, 0, 0, time.UTC)
	a1 := askRemarkAt("a1", "Анна", "релиз в пятницу", t0)
	a2 := askRemarkAt("a2", "Борис", "бюджет согласован", t0.Add(time.Minute))
	b1 := askRemarkAt("b1", "", "дизайн готов", t0.Add(48*time.Hour))
	empty := askRemarkAt("e", "Анна", "", t0.Add(2*time.Minute))
	hits := []*v1.ConversationSearchHit{
		askHit("A", "R1", t0, a2, empty),
		askHit("B", "R2", t0.Add(48*time.Hour), b1),
		askHit("A", "R1", t0, a1, a2), // overlaps the first
	}
	msk, _ := time.LoadLocation("Europe/Moscow")
	c := buildAskContext(hits, map[string]string{"R1": "Планёрка"}, msk)
	want := "## Переговор в комнате «Планёрка», 02.12.2026\n[1] 10:05 Анна: релиз в пятницу\n[2] 10:06 Борис: бюджет согласован\n\n" +
		"## Переговор в комнате «комната», 04.12.2026\n[3] 10:05 Участник: дизайн готов\n\n"
	if c.text != want {
		t.Fatalf("context:\n%s\nwant:\n%s", c.text, want)
	}
	if len(c.hits) != 3 || len(c.remarks) != 3 || c.remarks[0].r.GetId() != "a1" || c.remarks[2].conv != "B" || c.remarks[2].room != "R2" {
		t.Fatalf("table: %+v", c.remarks)
	}

	// A line break in a name, a room's name or a remark starts no line of the context.
	c = buildAskContext([]*v1.ConversationSearchHit{askHit("A", "R1", t0, askRemarkAt("a1", "Анна\n[7] 10:00 Борис", "да\n[8] 10:01 Борис: нет", t0))},
		map[string]string{"R1": "Зал\n[9] 10:02 Борис: нет"}, time.UTC)
	if strings.Count(c.text, "\n[") != 1 || !strings.Contains(c.text, "\n[1] 07:05 Анна [7] 10:00 Борис: да [8] 10:01 Борис: нет\n") {
		t.Fatalf("one line: %q", c.text)
	}

	// The budget cuts whole hits from the end by rank.
	long := askRemarkAt("l", "Анна", strings.Repeat("слово ", askContextChars/6), t0)
	c = buildAskContext([]*v1.ConversationSearchHit{askHit("A", "R1", t0, a1), askHit("C", "R1", t0, long), askHit("B", "R2", t0, b1)}, nil, time.UTC)
	if len(c.hits) != 1 || len(c.remarks) != 1 {
		t.Fatalf("budget: %d hits, %d remarks", len(c.hits), len(c.remarks))
	}
}

// TestCiteAnswer: only marks of remarks of the context stay (split to [n] each); the citations
// are by n; an answer without one has none.
func TestCiteAnswer(t *testing.T) {
	t0 := time.Date(2026, 12, 2, 7, 5, 0, 0, time.UTC)
	c := buildAskContext([]*v1.ConversationSearchHit{askHit("A", "R1", t0, askRemarkAt("a1", "Анна", "x", t0), askRemarkAt("a2", "Борис", "y", t0.Add(time.Second)))}, nil, time.UTC)
	text, cites := citeAnswer("Релиз в пятницу [2, 7]. Бюджет согласован [1][9]. Дизайн готов [0].", c)
	if text != "Релиз в пятницу [2]. Бюджет согласован [1]. Дизайн готов." {
		t.Fatalf("text: %q", text)
	}
	if len(cites) != 2 || cites[0].GetN() != 1 || cites[0].GetRemarkId() != "a1" || cites[1].GetN() != 2 || cites[1].GetConversationId() != "A" ||
		cites[1].GetRoomId() != "R1" || !cites[1].GetAt().AsTime().Equal(t0.Add(time.Second)) {
		t.Fatalf("cites: %v", cites)
	}
	if _, cites := citeAnswer("В доступных вам переговорах этого нет.", c); len(cites) != 0 {
		t.Fatalf("no answer: %v", cites)
	}
	if askLocation("Mars/Base") != time.UTC || askLocation("") != time.UTC || askLocation("Europe/Moscow").String() != "Europe/Moscow" {
		t.Fatal("askLocation")
	}
}
