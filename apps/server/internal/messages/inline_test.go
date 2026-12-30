package messages

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"testing"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/httpx"
)

func TestInlineKeyboardBounds(t *testing.T) {
	valid := func() *v1.InlineKeyboard {
		return &v1.InlineKeyboard{Rows: []*v1.InlineKeyboardRow{{Buttons: []*v1.InlineButton{{Id: "action", Label: "Подтвердить", Data: "public:v1"}}}}}
	}
	for name, change := range map[string]func(*v1.InlineKeyboard){
		"duplicate button": func(k *v1.InlineKeyboard) { k.Rows[0].Buttons = append(k.Rows[0].Buttons, k.Rows[0].Buttons[0]) },
		"too many rows": func(k *v1.InlineKeyboard) {
			k.Rows = append(k.Rows, k.Rows[0], k.Rows[0], k.Rows[0], k.Rows[0], k.Rows[0])
		},
		"empty row":        func(k *v1.InlineKeyboard) { k.Rows[0].Buttons = nil },
		"too many buttons": func(k *v1.InlineKeyboard) { k.Rows[0].Buttons = make([]*v1.InlineButton, 6) },
		"blank label":      func(k *v1.InlineKeyboard) { k.Rows[0].Buttons[0].Label = " " },
		"long label":       func(k *v1.InlineKeyboard) { k.Rows[0].Buttons[0].Label = strings.Repeat("я", 81) },
		"control label":    func(k *v1.InlineKeyboard) { k.Rows[0].Buttons[0].Label = "approve\nsecret" },
		"long data bytes":  func(k *v1.InlineKeyboard) { k.Rows[0].Buttons[0].Data = strings.Repeat("я", 257) },
		"bad id":           func(k *v1.InlineKeyboard) { k.Rows[0].Buttons[0].Id = "a b" },
		"bad user":         func(k *v1.InlineKeyboard) { k.AllowedUserIds = []string{"actor"} },
		"too many users":   func(k *v1.InlineKeyboard) { k.AllowedUserIds = make([]string, 51) },
	} {
		t.Run(name, func(t *testing.T) {
			k := valid()
			change(k)
			if _, err := encodeKeyboard(k); err == nil {
				t.Fatal("invalid keyboard accepted")
			}
		})
	}
	k := valid()
	k.Rows[0].Buttons[0].Label = strings.Repeat("я", 80)
	k.Rows[0].Buttons[0].Data = strings.Repeat("я", 256)
	if _, err := encodeKeyboard(k); err != nil {
		t.Fatal(err)
	}
	if data, err := encodeKeyboard(&v1.InlineKeyboard{}); err != nil || data != nil {
		t.Fatal("empty keyboard must remove actions")
	}
}

func TestInsertTextButton(t *testing.T) {
	kb := func(texts ...string) *v1.InlineKeyboard {
		k := &v1.InlineKeyboard{}
		for i, text := range texts {
			k.Rows = append(k.Rows, &v1.InlineKeyboardRow{Buttons: []*v1.InlineButton{{Id: "b" + strconv.Itoa(i), Label: "Поправить", Kind: v1.InlineButtonKind_INLINE_BUTTON_KIND_INSERT_TEXT, Text: text}}})
		}
		return k
	}
	full := strings.Repeat("я", MaxButtonText)
	for name, c := range map[string]struct {
		k      *v1.InlineKeyboard
		reason string
		ok     bool
	}{
		"line breaks":          {k: kb("Добрый день!\n\nТекст\r\n\tстрока"), ok: true},
		"at the limits":        {k: kb(full, full, full, full), ok: true},
		"no text":              {k: kb(""), reason: ReasonButtonTextRequired},
		"blank text":           {k: kb(" \n\t"), reason: ReasonButtonTextRequired},
		"invisible text":       {k: kb("\u200b\u202e\n"), reason: ReasonButtonTextRequired},
		"long text":            {k: kb(full + "я"), reason: ReasonButtonTextTooLong},
		"long texts in all":    {k: kb(full, full, full, full, "я"), reason: ReasonKeyboardTextTooLong},
		"control character":    {k: kb("a\x00b")},
		"text of a callback":   {k: &v1.InlineKeyboard{Rows: []*v1.InlineKeyboardRow{{Buttons: []*v1.InlineButton{{Id: "a", Label: "b", Text: "c"}}}}}},
		"contact field on it":  {k: &v1.InlineKeyboard{Rows: []*v1.InlineKeyboardRow{{Buttons: []*v1.InlineButton{{Id: "a", Label: "b", Text: "c", Kind: v1.InlineButtonKind_INLINE_BUTTON_KIND_INSERT_TEXT, Reason: "x"}}}}}},
		"a kind not known yet": {k: &v1.InlineKeyboard{Rows: []*v1.InlineKeyboardRow{{Buttons: []*v1.InlineButton{{Id: "a", Label: "b", Kind: 99}}}}}},
	} {
		t.Run(name, func(t *testing.T) {
			data, err := encodeKeyboard(c.k)
			if c.ok {
				var got v1.InlineKeyboard
				if err != nil || protojson.Unmarshal(data, &got) != nil || !proto.Equal(&got, c.k) {
					t.Fatalf("round trip: %v", err)
				}
				return
			}
			var e *httpx.Error
			if !errors.As(err, &e) || e.Status != http.StatusUnprocessableEntity || e.Reason != c.reason {
				t.Fatalf("want 422 %q, got %v", c.reason, err)
			}
		})
	}
}
