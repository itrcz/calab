package disk

import (
	"net/http"
	"strings"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/diskacl"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/perm"
)

// «Редактировать» of a legacy office file (doc, xls, ppt; CBF-190): the office package converts
// the bytes on the Document Server, then ConvertInPlace makes the result the item's current file
// and gives the item the new extension. The item stays the same row: its id, place, owner,
// access, links and journal; the legacy file becomes its previous version (disk_file_versions,
// «История»), like a save from the editor (SaveVersion). The legacy bytes are never written.

// ConvertInPlace makes f (stored by files.StoreSystemFile, counted in the quota, not attached)
// the current file of item itemID if that is still expect, and renames the item to name (« (2)»
// when a live item of its folder has it). The caller of r needs DISK_WRITE on the item, the item
// must be live (409 in the trash) and the workspace writable. When the current file is no longer
// expect but the item's name already ends in "."+ext (another click converted it first), nothing
// changes: the item is answered as it is with changed=false (the caller deletes f; idempotent).
// Otherwise a changed file is ErrStale. After the commit: DISK_ITEM_UPSERT and the blobs of pruned
// versions are deleted. changed is true whenever the transaction committed, with an error too
// (the item could not be read back): f is the item's current file then and must not be deleted.
func (s *Service) ConvertInPlace(r *http.Request, itemID, expect uuid.UUID, f sqlc.File, name, ext string) (out *v1.DiskItem, changed bool, err error) {
	ctx := r.Context()
	pre, err := s.db.Q.GetDiskItem(ctx, itemID)
	if db.IsNotFound(err) {
		return nil, false, errNoItem
	}
	if err != nil {
		return nil, false, err
	}
	var it sqlc.DiskItem
	var a access
	var chain []perm.DiskNode
	var pruned []sqlc.File
	err = s.db.Tx(ctx, func(q *sqlc.Queries) error {
		if err := writable(ctx, q, pre.WorkspaceID); err != nil {
			return err
		}
		// The quota's workspaces row first, then the tree (an upload's order), then the item.
		if err := q.LockDiskQuota(ctx, pre.WorkspaceID); err != nil {
			return err
		}
		if err := q.LockDiskTree(ctx, pre.WorkspaceID); err != nil {
			return err
		}
		if _, err := q.GetDiskItemForUpdate(ctx, itemID); err != nil {
			if db.IsNotFound(err) {
				return errNoItem
			}
			return err
		}
		if a, err = resolve(r, q, itemID); err != nil { // under the locks: the access of now
			return err
		}
		cur := a.item
		if cur.Kind != "file" || cur.FileID == nil {
			return ErrNotFile
		}
		if !a.bits.Has(perm.DiskWrite) {
			return httpx.Forbidden("DISK_WRITE required")
		}
		if cur.TrashedAt != nil {
			return errTrashed
		}
		if *cur.FileID != expect {
			if strings.HasSuffix(strings.ToLower(cur.Name), "."+ext) {
				it = cur
				return nil // converted by another click meanwhile
			}
			return ErrStale
		}
		old, err := q.GetFile(ctx, expect)
		if err != nil {
			return err
		}
		newName, err := freeName(ctx, q, cur.WorkspaceID, cur.ParentID, name, "file", &cur.ID)
		if err != nil {
			return err
		}
		if _, err = q.ReplaceDiskItemFile(ctx, sqlc.ReplaceDiskItemFileParams{ID: itemID, FileID: f.ID, Expect: expect}); err != nil {
			if db.IsNotFound(err) {
				return ErrStale
			}
			return err
		}
		if it, err = q.UpdateDiskItem(ctx, sqlc.UpdateDiskItemParams{ID: itemID, Name: &newName}); err != nil {
			return err
		}
		if pruned, err = storeVersion(ctx, q, it, old.ID, a.c.uid); err != nil {
			return err
		}
		before := snap{"file_id": old.ID.String(), "size": float64(old.Size), "sha256": old.Sha256, "name": cur.Name}
		after := snap{"file_id": f.ID.String(), "size": float64(f.Size), "sha256": f.Sha256, "name": it.Name}
		if err := s.journal(ctx, q, it, &a.c.uid, "edit", before, after); err != nil {
			return err
		}
		ch, err := diskacl.Load(ctx, q, []uuid.UUID{itemID})
		if err != nil {
			return err
		}
		chain, changed = ch.Nodes(itemID), true
		a.item, a.chain = it, ch
		return nil
	})
	if err != nil {
		return nil, false, err
	}
	if changed {
		s.dropBlobs(ctx, pruned)
		s.publish(ctx, it.WorkspaceID, []*v1.DispatchEvent{upsertEvent(it, chain, nil)})
	} else {
		a.item = it
	}
	if out, err = one(ctx, s.db.Q, a); err != nil {
		return nil, changed, err
	}
	s.editorsOf(ctx, []*v1.DiskItem{out})
	return out, changed, nil
}

// ItemFor is item id as the caller of r sees it (GET /api/disk/items/{id} of a file): 404 when
// they cannot.
func (s *Service) ItemFor(r *http.Request, id uuid.UUID) (*v1.DiskItem, error) {
	a, err := resolve(r, s.db.Q, id)
	if err != nil {
		return nil, err
	}
	out, err := one(r.Context(), s.db.Q, a)
	if err != nil {
		return nil, err
	}
	s.editorsOf(r.Context(), []*v1.DiskItem{out})
	return out, nil
}
