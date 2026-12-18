package bots

import (
	"context"

	"github.com/google/uuid"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/db/sqlc"
)

// deactivationAction is what disabling the owner's access to wsID does to one of their bots that
// is a member there (ADR-0197): created in wsID → its token is revoked (none when it has no
// token); added from elsewhere → it leaves wsID.
func deactivationAction(home, wsID uuid.UUID, hasToken bool) v1.DeactivationBotAction {
	switch {
	case home != wsID:
		return v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_REMOVED
	case hasToken:
		return v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_TOKEN_REVOKED
	default:
		return v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_UNSPECIFIED
	}
}

func botEffect(id uuid.UUID, name string, a v1.DeactivationBotAction) *v1.DeactivationBotEffect {
	return &v1.DeactivationBotEffect{BotUserId: id.String(), Name: name, Action: a}
}

// PreviewOwnerDeactivated implements workspaces.OwnedBots: what OwnerDeactivated would do now.
func (s *Service) PreviewOwnerDeactivated(ctx context.Context, q *sqlc.Queries, wsID, owner uuid.UUID) ([]*v1.DeactivationBotEffect, error) {
	rows, err := q.PreviewOwnedBotsInWorkspace(ctx, sqlc.PreviewOwnedBotsInWorkspaceParams{WorkspaceID: wsID, OwnerID: owner})
	if err != nil {
		return nil, err
	}
	out := []*v1.DeactivationBotEffect{}
	for _, b := range rows {
		if a := deactivationAction(b.WorkspaceID, wsID, b.HasToken); a != v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_UNSPECIFIED {
			out = append(out, botEffect(b.UserID, b.DisplayName, a))
		}
	}
	return out, nil
}

// OwnerDeactivated implements workspaces.OwnedBots (ADR-0197): the owner's access to wsID is
// disabled, so no bot token the person holds may act there any more. The bots they created in
// wsID lose their token (the bot and its history stay; a MANAGE_BOTS member of the workspace
// may reissue a token, which the person no longer sees); their bots added to wsID from another
// workspace leave wsID (they keep working at home, where the person may still work). Runs in
// the caller's transaction; returns what was done and, in after, the announcements.
func (s *Service) OwnerDeactivated(ctx context.Context, q *sqlc.Queries, wsID, owner uuid.UUID) ([]*v1.DeactivationBotEffect, func(context.Context), error) {
	owned, err := q.ListOwnedBotsInWorkspace(ctx, sqlc.ListOwnedBotsInWorkspaceParams{WorkspaceID: wsID, OwnerID: owner})
	if err != nil {
		return nil, nil, err
	}
	type revoked struct {
		id  uuid.UUID
		old *uuid.UUID
	}
	var (
		rv      []revoked
		gone    []uuid.UUID
		effects = []*v1.DeactivationBotEffect{}
	)
	for _, b := range owned {
		switch a := deactivationAction(b.WorkspaceID, wsID, b.HasToken); a {
		case v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_TOKEN_REVOKED:
			if _, err := q.RevokeBotToken(ctx, b.UserID); err != nil {
				return nil, nil, err
			}
			rv = append(rv, revoked{id: b.UserID, old: b.TokenID})
			effects = append(effects, botEffect(b.UserID, b.DisplayName, a))
		case v1.DeactivationBotAction_DEACTIVATION_BOT_ACTION_REMOVED:
			if _, err := q.RemoveMember(ctx, sqlc.RemoveMemberParams{WorkspaceID: wsID, UserID: b.UserID}); err != nil {
				return nil, nil, err
			}
			if err := q.DeleteUserOverridesInWorkspace(ctx, sqlc.DeleteUserOverridesInWorkspaceParams{WorkspaceID: wsID, UserID: b.UserID.String()}); err != nil {
				return nil, nil, err
			}
			gone = append(gone, b.UserID)
			effects = append(effects, botEffect(b.UserID, b.DisplayName, a))
		}
	}
	if len(effects) == 0 {
		return effects, nil, nil
	}
	return effects, func(ctx context.Context) {
		for _, b := range rv {
			if s.auth != nil {
				s.auth.BotTokenChanged(ctx, b.id, b.old)
			}
			s.announce(ctx, b.id)
		}
		for _, id := range gone {
			s.left(ctx, wsID, id)
		}
		s.hooks.invalidate()
	}, nil
}
