package office

import (
	"context"
	"errors"
	"log/slog"
	"net/http"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/httpx"
)

// «Редактировать» of a legacy Disk file (doc, xls, ppt; CBF-190): the item itself becomes
// docx, xlsx or pptx — the same id, place, links and access, the new extension, the OOXML as its
// current file and the legacy file as its previous version in «История». The Document Server's
// conversion makes the bytes (as «Сохранить как»); nothing is ever written in a legacy format.
// The client then opens the item again, in edit mode when ModeOf says so.

// upgradeItem: POST /api/disk/items/{id}/office/upgrade → 200 DiskItemResponse.
func (s *Service) upgradeItem(w http.ResponseWriter, r *http.Request) error {
	uid := auth.MustFromContext(r.Context()).UserID
	itemID, err := httpx.PathUUID(r, "id", "item")
	if err != nil {
		return err
	}
	if err := s.takeConvert(r); err != nil {
		return err
	}
	it, err := s.store.ItemFor(r.Context(), uid, itemID)
	if errors.Is(err, ErrNotFound) {
		return httpx.NotFound("item")
	}
	if err != nil {
		return err
	}
	src, ok := FormatOf(it.Name)
	if !ok {
		return errNoConvert
	}
	if src.ConvertTo == "" {
		if !isConvertTarget(src.Ext) {
			return errNoConvert
		}
		// Converted already (another click, another member): answered as it is.
		item, err := s.store.DiskItem(r, itemID)
		if errors.Is(err, ErrNotFound) {
			return httpx.NotFound("item")
		}
		if err != nil {
			return err
		}
		httpx.Write(w, http.StatusOK, &v1.DiskItemResponse{Item: item})
		return nil
	}
	// The editor's own rule (the phone aside: the client offers no button there).
	switch _, reason := ModeOf(it, src, false); reason {
	case v1.OfficeViewReason_OFFICE_VIEW_REASON_LEGACY_FORMAT:
	case v1.OfficeViewReason_OFFICE_VIEW_REASON_TRASHED:
		return httpx.Conflict("the item is in the trash")
	case v1.OfficeViewReason_OFFICE_VIEW_REASON_READ_ONLY_WORKSPACE:
		return httpx.Forbidden("the workspace takes no changes")
	default:
		return httpx.Forbidden("DISK_WRITE required")
	}
	if it.Size > s.cfg.MaxSize {
		return s.tooLarge()
	}
	dst, _ := formatByExt(src.ConvertTo)
	tok, err := signURL(s.cfg.URLKey, opFile, it.ID, it.FileID, "", s.Now().Add(s.cfg.FileURLTTL))
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(r.Context(), ConvertTimeout)
	defer cancel()
	body, err := s.converted(ctx, src, dst, it.FileID, it.Name, tok)
	if err != nil {
		return err
	}
	item, err := s.store.ConvertInPlace(r, it.ID, it.FileID, renamed(it.Name, src, dst), dst, body)
	switch {
	case errors.Is(err, ErrNotFound):
		return httpx.NotFound("item")
	case errors.Is(err, ErrConflict):
		return httpx.Conflict("the file changed meanwhile")
	case err != nil:
		return err
	}
	slog.InfoContext(ctx, "office: converted in place", "user", uid, "item", it.ID, "from", src.Ext, "to", dst.Ext)
	httpx.Write(w, http.StatusOK, &v1.DiskItemResponse{Item: item})
	return nil
}

// isConvertTarget reports whether ext is what a legacy format converts to (docx, xlsx, pptx).
func isConvertTarget(ext string) bool {
	for _, f := range formats {
		if f.ConvertTo == ext {
			return true
		}
	}
	return false
}
