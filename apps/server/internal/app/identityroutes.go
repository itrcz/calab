package app

import (
	"context"

	v1 "github.com/calaba/calaba/server/gen/calaba/v1"
	"github.com/calaba/calaba/server/internal/auth"
	"github.com/calaba/calaba/server/internal/builtinstickers"
	"github.com/calaba/calaba/server/internal/db"
	"github.com/calaba/calaba/server/internal/db/sqlc"
	"github.com/calaba/calaba/server/internal/httpx"
	"github.com/calaba/calaba/server/internal/identitypolicy"
	"github.com/calaba/calaba/server/internal/redisx"
	"github.com/google/uuid"
	"net/http"
	"strings"
)

type identityScope uint8

const (
	scopePublic identityScope = iota + 1
	scopeGlobal
	scopeAdmin
	scopeProfile
	scopeAggregate
	scopeWorkspace
	scopeFile
	scopeVoice
	scopeCapability
	scopeRoom
	scopeMessage
	scopeBoard
	scopeTask
	scopeCategory
	scopePack
	scopeSticker
	scopeEvent
	scopeApp
	scopeMachine
	scopeAdmission
	scopeBoardCategory
	scopeChecklist
	scopeChecklistItem
	scopeForm

	scopeTaskMilestone
	scopeRule
	scopeAchievement
	// scopeBilling: the owner money routes of /api/workspaces/{id}/billing. Resolved and checked
	// like scopeWorkspace; a separate scope so billing suspension (ADR-0080 §12) can keep the
	// owner's recovery scope open while it closes the rest of the workspace.
	scopeBilling
	// scopeDiskItem: /api/disk/items/{id} (ADR-0094), the item's workspace.
	scopeDiskItem
	// scopeWikiPage: /api/wiki/pages/{id} (ADR-0096), the page's workspace.
	scopeWikiPage
	// scopeCanvasItem: /api/canvas/items/{id} (ADR-0126), the item's workspace.
	scopeCanvasItem
	// scopeCanvasComment: /api/canvas/comments/{id} (ADR-0127 wave 4), the workspace of the
	// comment's canvas.
	scopeCanvasComment
	// scopeOffice: GET /api/office/config (ADR-0143) — ?item= is a Disk item (its workspace, like
	// scopeDiskItem); ?file= is an attachment, checked like scopeFile reads (files.CanRead in the
	// handler under this exact policy context).
	scopeOffice
	// scopeConversation: /api/conversations/{id} (ADR-0181), the conversation's workspace.
	scopeConversation
)

// billingRecoveryRoutes: workspace routes besides scopeBilling the owner (and a BILLING_TOPUP /
// MANAGE holder, ADR-0087) keeps under a billing suspension (the paywall shows the workspace's
// name and icon). Everyone else gets 403
// WORKSPACE_SUSPENDED / WORKSPACE_BILLING_SUSPENDED there too.
var billingRecoveryRoutes = map[string]bool{
	"GET /api/workspaces/{id}": true,
}

// identityRoutes enumerates every route. Unknown paths fail closed; a new registration
// always requires an explicit authority and resource classification.
var identityRoutes = map[string]identityScope{
	"GET /api/workspaces/{id}/calendar.ics":             scopeWorkspace,
	"GET /api/events/{id}/calendar.ics":                 scopeEvent,
	"GET /api/workspaces/{id}/calendar-subscription":    scopeWorkspace,
	"POST /api/workspaces/{id}/calendar-subscription":   scopeWorkspace,
	"PUT /api/workspaces/{id}/calendar-subscription":    scopeWorkspace,
	"DELETE /api/workspaces/{id}/calendar-subscription": scopeWorkspace,
	"GET /api/calendar-feed.ics":                        scopePublic,
	"GET /api/calendar-connect":                         scopePublic,
	"POST /api/me/calendar-widget":                      scopeAggregate,
	"GET /api/calendar-widget":                          scopePublic, // ADR-0145: purpose-specific grant and fresh session/policy checks.
	// Native endpoint management uses independent local-account authority. Delivery and
	// resolve additionally recheck the exact persisted session against the target policy.
	"GET /api/me/push-capabilities":                                                     scopeGlobal,
	"POST /api/me/push-devices":                                                         scopeGlobal,
	"DELETE /api/me/push-devices/{id}":                                                  scopeGlobal,
	"POST /api/me/push-resolve":                                                         scopeGlobal,
	"GET /api/stickers/builtin/{name}":                                                  scopePublic,
	"PUT /api/workspaces/{workspace_id}/identity/policy":                                scopePublic,
	"PUT /api/workspaces/{workspace_id}/identity/directory/members/{user_id}":           scopePublic,
	"PUT /api/workspaces/{workspace_id}/identity/directory":                             scopePublic,
	"PUT /api/workspaces/{workspace_id}/identity/connection":                            scopePublic,
	"POST /oidc/workspaces/{workspace}/userinfo":                                        scopePublic,
	"POST /oidc/workspaces/{workspace}/token":                                           scopePublic,
	"POST /oidc/workspaces/{workspace}/revoke":                                          scopePublic,
	"POST /oidc/workspaces/{workspace}/authorize":                                       scopePublic,
	"POST /api/workspaces/{workspace}/oauth/clients/{client}/rotate-secret":             scopePublic,
	"POST /api/workspaces/{workspace}/oauth/clients":                                    scopePublic,
	"POST /api/workspaces/{workspace_id}/identity/test":                                 scopePublic,
	"POST /api/workspaces/{workspace_id}/identity/recovery-kit":                         scopePublic,
	"POST /api/workspaces/{workspace_id}/identity/directory/test":                       scopePublic,
	"POST /api/workspaces/{workspace_id}/identity/directory/sync":                       scopePublic,
	"POST /api/workspaces/{workspace_id}/identity/connections/{connection_id}/activate": scopePublic,
	"POST /api/oauth/requests/{request}/decision":                                       scopePublic,
	"POST /api/oauth/requests/{request}/bind":                                           scopePublic,
	"POST /api/auth/sso/workspaces/{workspace_id}/recover":                              scopePublic,
	"POST /api/auth/sso/workspaces/{workspace_id}/begin":                                scopePublic,
	"POST /api/auth/sso/workspaces/{id}/refresh":                                        scopePublic,
	"POST /api/auth/sso/workspaces/{id}/logout":                                         scopePublic,
	"POST /api/auth/sso/finish":                                                         scopePublic,
	"POST /api/auth/sso/exchange":                                                       scopePublic,
	"POST /api/auth/local/reauth":                                                       scopePublic,
	"PATCH /api/workspaces/{workspace}/oauth/clients/{client}":                          scopePublic,
	"OPTIONS /oidc/workspaces/{workspace}/{endpoint}":                                   scopePublic,
	"GET /oidc/workspaces/{workspace}/userinfo":                                         scopePublic,
	"GET /oidc/workspaces/{workspace}/jwks":                                             scopePublic,
	"GET /oidc/workspaces/{workspace}/authorize":                                        scopePublic,
	"GET /oidc/workspaces/{workspace}/.well-known/openid-configuration":                 scopePublic,
	"GET /api/workspaces/{workspace}/oauth/clients/{client}":                            scopePublic,
	"GET /api/workspaces/{workspace}/oauth/clients":                                     scopePublic,
	"GET /api/workspaces/{workspace_id}/identity/directory/members":                     scopePublic,
	"GET /api/workspaces/{workspace_id}/identity/directory":                             scopePublic,
	"GET /api/workspaces/{workspace_id}/identity":                                       scopePublic,
	"GET /api/me/oauth-grants":                                                          scopePublic,
	"GET /api/auth/sso/workspaces/{slug}":                                               scopePublic,
	"GET /api/auth/sso/callback/{connection_id}":                                        scopePublic,
	"GET /api/auth/sso/browser-start":                                                   scopePublic,
	"GET /.well-known/oauth-authorization-server/oidc/workspaces/{workspace}":           scopePublic,
	"DELETE /api/workspaces/{workspace}/oauth/clients/{client}":                         scopePublic,
	"DELETE /api/workspaces/{workspace_id}/identity/link":                               scopePublic,
	"DELETE /api/me/oauth-grants/{grant}":                                               scopePublic,
	"/api/":                                                                             scopePublic,
	"DELETE /api/boards/{id}":                                                           scopeBoard,
	"DELETE /api/boards/{id}/favorite":                                                  scopeBoard,
	"DELETE /api/boards/{id}/hidden":                                                    scopeBoard,
	"DELETE /api/boards/{id}/labels/{sid}":                                              scopeBoard,
	"DELETE /api/boards/{id}/milestones/{sid}":                                          scopeBoard,
	"DELETE /api/boards/{id}/projects/{sid}":                                            scopeBoard,
	"DELETE /api/boards/{id}/projects/{sid}/documents/{did}":                            scopeBoard,
	"DELETE /api/boards/{id}/projects/{sid}/favorite":                                   scopeBoard,
	"DELETE /api/boards/{id}/statuses/{sid}":                                            scopeBoard,
	"DELETE /api/boards/{id}/views/{sid}":                                               scopeBoard,
	"DELETE /api/bots/me/webhook":                                                       scopeMachine,
	"DELETE /api/categories/{id}":                                                       scopeCategory,
	"DELETE /api/events/{id}":                                                           scopeEvent,
	"DELETE /api/events/{id}/comments/{comment_id}":                                     scopeEvent,
	"DELETE /api/me/blocked-bots/{id}":                                                  scopeGlobal,
	"DELETE /api/me/caldav":                                                             scopeGlobal,
	"DELETE /api/me/external-events":                                                    scopeGlobal,
	"DELETE /api/me/sessions/{id}":                                                      scopeGlobal,
	"PATCH /api/me/sessions/{id}":                                                       scopeGlobal, // the `conversations` scope of an MCP connection (ADR-0181 addendum)
	"DELETE /api/me/sticker-packs/{id}":                                                 scopeGlobal,
	"DELETE /api/messages/{id}":                                                         scopeMessage,
	"DELETE /api/messages/{id}/pin":                                                     scopeMessage,
	"DELETE /api/messages/{id}/reactions/{emoji}":                                       scopeMessage,
	"DELETE /api/notes/{id}":                                                            scopeGlobal,
	"DELETE /api/rooms/{id}":                                                            scopeRoom,
	"DELETE /api/rooms/{id}/admissions/me":                                              scopeRoom,
	"DELETE /api/rooms/{id}/calls/{cid}":                                                scopeRoom,
	"DELETE /api/rooms/{id}/invites/{inviteId}":                                         scopeRoom,
	"DELETE /api/rooms/{id}/recordings/{rid}":                                           scopeRoom,
	"DELETE /api/sticker-packs/{id}":                                                    scopePack,
	"DELETE /api/stickers/{id}":                                                         scopeSticker,
	"DELETE /api/tasks/{id}/git-links/{link}":                                           scopeTask,
	"DELETE /api/tasks/{id}/relations":                                                  scopeTask,
	"DELETE /api/tasks/{id}/watchers":                                                   scopeTask,
	"DELETE /api/users/{id}/note":                                                       scopeGlobal,
	"DELETE /api/workspace-apps/{appId}":                                                scopeApp,
	"DELETE /api/workspaces/{id}":                                                       scopeWorkspace,
	"DELETE /api/workspaces/{id}/backgrounds/{bgId}":                                    scopeWorkspace,
	"DELETE /api/workspaces/{id}/badges/{badgeId}":                                      scopeWorkspace,
	"DELETE /api/workspaces/{id}/departments/{departmentId}":                            scopeWorkspace,
	"DELETE /api/workspaces/{id}/bans/{userId}":                                         scopeWorkspace,
	"DELETE /api/workspaces/{id}/deactivated/{userId}":                                  scopeWorkspace,
	"PATCH /api/workspaces/{id}/bots/{botId}":                                           scopeWorkspace, // ADR-0106
	"DELETE /api/workspaces/{id}/bots/{botId}":                                          scopeWorkspace,
	"DELETE /api/workspaces/{id}/bots/{botId}/avatar":                                   scopeWorkspace,
	"DELETE /api/workspaces/{id}/bots/{botId}/token":                                    scopeWorkspace,
	"DELETE /api/workspaces/{id}/integrations/gptunnel":                                 scopeWorkspace,
	"DELETE /api/workspaces/{id}/invites/email/{inviteId}":                              scopeWorkspace,
	"DELETE /api/workspaces/{id}/invites/{inviteId}":                                    scopeWorkspace,
	"DELETE /api/workspaces/{id}/members/{userId}":                                      scopeWorkspace,
	"DELETE /api/workspaces/{id}/roles/{roleId}":                                        scopeWorkspace,
	"DELETE /api/workspaces/{id}/sounds/{soundId}":                                      scopeWorkspace,
	"GET /api/admin/users/{id}/storage-quota":                                           scopeAdmin,
	"GET /api/admin/workspaces":                                                         scopeAdmin,
	"GET /api/admin/workspaces/{id}":                                                    scopeAdmin,
	"GET /api/admin/workspaces/{id}/plan/log":                                           scopeAdmin,
	"GET /api/boards/{id}/forms":                                                        scopeBoard,
	"POST /api/boards/{id}/forms":                                                       scopeBoard,
	"PUT /api/boards/{id}/forms/{fid}":                                                  scopeBoard,
	"DELETE /api/boards/{id}/forms/{fid}":                                               scopeBoard,
	"POST /api/boards/{id}/forms/preview":                                               scopeBoard,
	"GET /api/forms/{code}":                                                             scopeForm,
	"POST /api/forms/{code}/submissions":                                                scopeForm,
	"GET /api/public/forms/{code}":                                                      scopePublic,
	"POST /api/public/forms/{code}/submissions":                                         scopePublic,
	"POST /api/forms/{code}/files":                                                      scopeForm,
	"POST /api/public/forms/{code}/files":                                               scopePublic,

	"GET /api/workspaces/{id}/achievements":                               scopeWorkspace,
	"POST /api/workspaces/{id}/achievements":                              scopeWorkspace,
	"PATCH /api/achievements/{id}":                                        scopeAchievement,
	"DELETE /api/achievements/{id}":                                       scopeAchievement,
	"GET /api/workspaces/{id}/members/{userId}/achievements":              scopeWorkspace,
	"POST /api/workspaces/{id}/members/{userId}/achievements":             scopeWorkspace,
	"DELETE /api/workspaces/{id}/members/{userId}/achievements/{grantId}": scopeWorkspace,
	"GET /api/boards/{id}":                                                scopeBoard,
	"GET /api/boards/{id}/activity":                                       scopeBoard,
	"GET /api/boards/{id}/permissions":                                    scopeBoard,
	"GET /api/boards/{id}/tasks":                                          scopeBoard,
	"GET /api/boards/{id}/views":                                          scopeBoard,
	"GET /api/boards/{id}/projects":                                       scopeBoard,
	"GET /api/boards/{id}/projects/{sid}/documents":                       scopeBoard,
	"GET /api/bots/me":                                                    scopeMachine,
	"GET /api/bots/me/webhook":                                            scopeMachine,
	"GET /api/bots/{ref}":                                                 scopeGlobal,
	"GET /api/dms":                                                        scopeGlobal,
	"GET /api/dms/candidates":                                             scopeGlobal,
	"GET /api/event-rsvp":                                                 scopeCapability,
	"GET /api/events/{id}":                                                scopeEvent,
	"GET /api/events/{id}/comments":                                       scopeEvent,
	"GET /api/files/{id}":                                                 scopeFile,
	"GET /api/files/{id}/thumbnail":                                       scopeFile,
	"GET /api/invites/{code}":                                             scopeCapability,
	"GET /api/me":                                                         scopeProfile,
	"GET /api/me/blocked-bots":                                            scopeGlobal,
	"GET /api/me/caldav":                                                  scopeGlobal,
	"GET /api/me/events/today":                                            scopeAggregate,
	"GET /api/me/events/by-uid":                                           scopeAggregate,
	"GET /api/me/external-events":                                         scopeGlobal,
	"GET /api/me/mentions":                                                scopeAggregate,
	"GET /api/me/sessions":                                                scopeGlobal,
	"GET /api/me/sticker-packs":                                           scopeAggregate,
	"GET /api/me/task-notices":                                            scopeAggregate,
	"GET /api/me/wiki-notices":                                            scopeAggregate, // CBF-303
	"GET /api/me/tasks":                                                   scopeAggregate,
	"GET /api/search":                                                     scopeAggregate,
	"GET /api/messages/{id}/reactions/{emoji}":                            scopeMessage,
	"GET /api/notes":                                                      scopeGlobal,
	"GET /api/room-invites/{code}":                                        scopeCapability,
	"GET /api/rooms/{id}":                                                 scopeRoom,
	"GET /api/rooms/{id}/admissions":                                      scopeRoom,
	"GET /api/rooms/{id}/bot-commands":                                    scopeRoom,
	"GET /api/rooms/{id}/invites":                                         scopeRoom,
	"GET /api/rooms/{id}/messages":                                        scopeRoom,
	"GET /api/rooms/{id}/messages/{messageId}":                            scopeRoom,
	"GET /api/rooms/{id}/messages/{messageId}/readers":                    scopeRoom,
	"GET /api/rooms/{id}/pins":                                            scopeRoom,
	"GET /api/rooms/{id}/threads":                                         scopeRoom,      // CBF-337: every thread of the room
	"GET /api/rooms/{id}/threads/{rootId}":                                scopeRoom,      // ADR-0192
	"PUT /api/rooms/{id}/threads/{rootId}/read":                           scopeRoom,      // ADR-0192 §2
	"PUT /api/rooms/{id}/threads/{rootId}/subscription":                   scopeRoom,      // ADR-0192 §2
	"GET /api/me/threads":                                                 scopeAggregate, // ADR-0192 §2: rooms seen now
	"GET /api/rooms/{id}/recordings/{rid}/transcript":                     scopeRoom,
	"GET /api/sticker-packs/{id}":                                         scopePack,
	"GET /api/t/{key}":                                                    scopeAggregate,
	"GET /api/tasks/{id}":                                                 scopeTask,
	"GET /api/tasks/{id}/activity":                                        scopeTask,
	"GET /api/tasks/{id}/status-spans":                                    scopeTask,
	"GET /api/tasks/{id}/mention-access":                                  scopeTask,
	"GET /api/unfurl":                                                     scopeGlobal,
	"GET /api/unfurl/image":                                               scopeGlobal,
	"GET /api/users/{id}/note":                                            scopeGlobal,
	"GET /api/version":                                                    scopePublic,
	"GET /api/workspaces":                                                 scopeAggregate,
	"GET /api/workspaces/discover":                                        scopeGlobal,
	"GET /api/workspaces/{id}":                                            scopeWorkspace,
	"GET /api/workspaces/{id}/apps":                                       scopeWorkspace,
	"GET /api/workspaces/{id}/backgrounds":                                scopeWorkspace,
	"GET /api/workspaces/{id}/badges":                                     scopeWorkspace,
	"GET /api/workspaces/{id}/departments":                                scopeWorkspace,
	"GET /api/workspaces/{id}/bans":                                       scopeWorkspace,
	"GET /api/workspaces/{id}/deactivated":                                scopeWorkspace,
	"GET /api/workspaces/{id}/deactivated/{userId}/preview":               scopeWorkspace,
	"GET /api/workspaces/{id}/birthdays":                                  scopeWorkspace,
	"GET /api/workspaces/{id}/boards":                                     scopeWorkspace,
	"GET /api/workspaces/{id}/bots":                                       scopeWorkspace,
	"GET /api/workspaces/{id}/calls":                                      scopeWorkspace,
	"GET /api/workspaces/{id}/bot-contact-shares":                         scopeWorkspace,
	"GET /api/workspaces/{id}/categories":                                 scopeWorkspace,
	"GET /api/workspaces/{id}/events":                                     scopeWorkspace,
	"GET /api/workspaces/{id}/freebusy":                                   scopeWorkspace,
	"GET /api/workspaces/{id}/integrations/gptunnel":                      scopeWorkspace,
	"GET /api/workspaces/{id}/invites":                                    scopeWorkspace,
	"GET /api/workspaces/{id}/invites/email":                              scopeWorkspace,
	"GET /api/workspaces/{id}/members":                                    scopeWorkspace,
	"GET /api/workspaces/{id}/members/birthdays":                          scopeWorkspace,
	"GET /api/workspaces/{id}/members/{userId}":                           scopeWorkspace,
	"GET /api/workspaces/{id}/users":                                      scopeWorkspace,
	"GET /api/workspaces/{id}/former-members":                             scopeWorkspace,
	"GET /api/workspaces/{id}/messages/search":                            scopeWorkspace,
	"GET /api/workspaces/{id}/roles":                                      scopeWorkspace,
	"GET /api/workspaces/{id}/rooms":                                      scopeWorkspace,
	"GET /api/workspaces/{id}/sip":                                        scopeWorkspace,
	"GET /api/workspaces/{id}/sip/extensions":                             scopeWorkspace,
	"GET /api/workspaces/{id}/sip/groups":                                 scopeWorkspace,
	"GET /api/workspaces/{id}/sip/ivr":                                    scopeWorkspace,
	"GET /api/workspaces/{id}/sip/calls":                                  scopeWorkspace,
	"GET /api/workspaces/{id}/ai":                                         scopeWorkspace,
	"GET /api/workspaces/{id}/ai/status":                                  scopeWorkspace,
	"GET /api/workspaces/{id}/sounds":                                     scopeWorkspace,
	"GET /api/workspaces/{id}/sticker-packs":                              scopeWorkspace,
	"GET /api/workspaces/{id}/tasks/search":                               scopeWorkspace,
	"GET /api/workspaces/{id}/recent-tasks":                               scopeWorkspace,
	"GET /gateway":                                                        scopePublic,
	"GET /healthz":                                                        scopePublic,
	"GET /metrics":                                                        scopePublic,
	"GET /readyz":                                                         scopePublic,
	"PATCH /api/boards/{id}":                                              scopeBoard,
	"PATCH /api/boards/{id}/labels/{sid}":                                 scopeBoard,
	"PATCH /api/boards/{id}/milestones/{sid}":                             scopeBoard,
	"PATCH /api/boards/{id}/projects/{sid}":                               scopeBoard,
	"PATCH /api/boards/{id}/statuses/{sid}":                               scopeBoard,
	"PATCH /api/boards/{id}/views/{sid}":                                  scopeBoard,
	"PATCH /api/bots/me":                                                  scopeMachine,
	"PATCH /api/categories/{id}":                                          scopeCategory,
	"PATCH /api/dms/{id}/state":                                           scopeGlobal,
	"PATCH /api/events/{id}":                                              scopeEvent,
	"PATCH /api/events/{id}/comments/{comment_id}":                        scopeEvent,
	"PATCH /api/me":                                                       scopeGlobal,
	"GET /api/usernames/{name}/available":                                 scopeGlobal,
	"PATCH /api/me/caldav":                                                scopeGlobal,
	"PATCH /api/me/email":                                                 scopeGlobal,
	"PATCH /api/me/password":                                              scopeGlobal,
	"POST /api/me/delete":                                                 scopeGlobal, // ADR-0153: local-account session, password in the body
	"PATCH /api/me/status":                                                scopeGlobal,
	"PUT /api/me/voice-mute":                                              scopeGlobal, // ADR-0168
	"PATCH /api/messages/{id}":                                            scopeMessage,
	"PATCH /api/notes/{id}":                                               scopeGlobal,
	"PATCH /api/rooms/{id}":                                               scopeRoom,
	"PATCH /api/rooms/{id}/invites/{inviteId}":                            scopeRoom,
	"PATCH /api/rooms/{id}/voice-status":                                  scopeRoom,
	"PATCH /api/sticker-packs/{id}":                                       scopePack,
	"PATCH /api/stickers/{id}":                                            scopeSticker,
	"PATCH /api/tasks/{id}":                                               scopeTask,
	"PATCH /api/voice/self":                                               scopeVoice,
	"PATCH /api/workspace-apps/{appId}":                                   scopeApp,
	"PATCH /api/workspaces/{id}":                                          scopeWorkspace,
	"PATCH /api/workspaces/{id}/backgrounds/{bgId}":                       scopeWorkspace,
	"PATCH /api/workspaces/{id}/badges/{badgeId}":                         scopeWorkspace,
	"PATCH /api/workspaces/{id}/departments/{departmentId}":               scopeWorkspace,
	"PATCH /api/workspaces/{id}/members/{userId}":                         scopeWorkspace,
	"PATCH /api/workspaces/{id}/members/{userId}/birthday":                scopeWorkspace,
	"PATCH /api/workspaces/{id}/roles/{roleId}":                           scopeWorkspace,
	"PATCH /api/workspaces/{id}/sounds/{soundId}":                         scopeWorkspace,
	"POST /api/auth/login":                                                scopePublic,
	"POST /api/auth/logout":                                               scopePublic,
	"POST /api/auth/password/forgot":                                      scopePublic,
	"POST /api/auth/password/reset":                                       scopePublic,
	"POST /api/auth/refresh":                                              scopePublic,
	"POST /api/auth/register":                                             scopePublic,
	"POST /api/auth/verify":                                               scopeGlobal,
	"POST /api/auth/verify/send":                                          scopeGlobal,
	"POST /api/boards/{id}/files":                                         scopeBoard,
	"POST /api/boards/{id}/labels":                                        scopeBoard,
	"POST /api/boards/{id}/milestones":                                    scopeBoard,
	"POST /api/boards/{id}/projects":                                      scopeBoard,
	"POST /api/boards/{id}/projects/{sid}/documents":                      scopeBoard,
	"POST /api/boards/{id}/restore":                                       scopeBoard,
	"POST /api/boards/{id}/statuses":                                      scopeBoard,
	"POST /api/boards/{id}/tasks":                                         scopeBoard,
	"POST /api/boards/{id}/views":                                         scopeBoard,
	"POST /api/calls/{id}/accept":                                         scopeGlobal,
	"POST /api/calls/{id}/cancel":                                         scopeGlobal,
	"POST /api/calls/{id}/decline":                                        scopeGlobal,
	"POST /api/calls/{id}/hangup":                                         scopeGlobal,
	"POST /api/dms":                                                       scopeGlobal,
	"POST /api/dms/{id}/call":                                             scopeGlobal,
	"POST /api/dms/{id}/files":                                            scopeGlobal,
	"POST /api/event-rsvp":                                                scopeCapability,
	"POST /api/files/convert":                                             scopeGlobal,
	"POST /api/invites/{code}/join":                                       scopeAdmission,
	"POST /api/mailbox/hosting-check":                                     scopeMachine, // ADR-0101: bot asks, server checks
	"POST /api/mailbox/password-reset":                                    scopeMachine, // ADR-0101: bot asks, server resets
	"POST /api/mailbox/password/redeem":                                   scopePublic,  // ADR-0101: the one-time token is the credential
	"POST /api/me/avatar":                                                 scopeGlobal,
	"POST /api/me/blocked-bots/{id}":                                      scopeGlobal,
	"POST /api/me/caldav":                                                 scopeGlobal,
	"POST /api/me/caldav/sync":                                            scopeGlobal,
	"POST /api/me/external-events/rsvp":                                   scopeGlobal,
	"POST /api/messages/{id}/interactions":                                scopeMessage,
	"POST /api/messages/{id}/buttons/{buttonId}/contact":                  scopeMessage,
	"POST /api/notes":                                                     scopeGlobal,
	"POST /api/room-invites/{code}/join":                                  scopeCapability,
	"POST /api/rooms/{id}/admissions/{userId}":                            scopeRoom,
	"POST /api/rooms/{id}/calls":                                          scopeRoom,
	"POST /api/rooms/{id}/camera/request":                                 scopeRoom,
	"POST /api/rooms/{id}/camera/stop":                                    scopeRoom,
	"POST /api/rooms/{id}/invites":                                        scopeRoom,
	"POST /api/rooms/{id}/join":                                           scopeRoom,
	"POST /api/rooms/{id}/make-permanent":                                 scopeRoom,
	"POST /api/rooms/{id}/take-over":                                      scopeRoom,
	"POST /api/rooms/{id}/messages":                                       scopeRoom,
	"POST /api/rooms/{id}/messages/{mid}/forward":                         scopeRoom,
	"POST /api/rooms/{id}/recording/start":                                scopeRoom,
	"POST /api/rooms/{id}/restore":                                        scopeRoom,
	"POST /api/rooms/{id}/recording/stop":                                 scopeRoom,
	"POST /api/rooms/{id}/recordings/{rid}/recheck":                       scopeRoom,
	"POST /api/rooms/{id}/recordings/{rid}/retranscribe":                  scopeRoom,
	"POST /api/rooms/{id}/recordings/{rid}/reupload":                      scopeRoom,
	"POST /api/rooms/{id}/sounds/play":                                    scopeRoom,
	"POST /api/rooms/{id}/stream/request":                                 scopeRoom,
	"POST /api/rooms/{id}/voice/leave":                                    scopeRoom,
	"POST /api/rooms/{id}/voice/companion":                                scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/allow-camera":                    scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/disconnect":                      scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/move":                            scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/mute":                            scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/stop-camera":                     scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/stop-stream":                     scopeRoom,
	"POST /api/rooms/{id}/voice/{userId}/unmute":                          scopeRoom,
	"GET /api/internal/ivr-agent":                                         scopePublic,
	"GET /api/internal/ivr-agent/files/{id}":                              scopePublic,
	"GET /api/internal/sipreg-agent":                                      scopePublic,
	"GET /api/internal/recorder-agent":                                    scopePublic, // ADR-0181: RECORDER_AGENT_TOKEN
	"PUT /api/internal/recorder/phrases/{id}":                             scopePublic, // ADR-0181: RECORDER_AGENT_TOKEN
	"POST /api/internal/recorder/speech/{id}":                             scopePublic, // ADR-0181 addendum 2026-12-08: RECORDER_AGENT_TOKEN
	"POST /api/rtc/webhook":                                               scopePublic,
	"POST /api/sticker-packs/{id}/stickers":                               scopePack,
	"POST /api/tasks/{id}/approval":                                       scopeTask,
	"POST /api/tasks/{id}/archive":                                        scopeTask,
	"POST /api/tasks/{id}/restore":                                        scopeTask,
	"POST /api/tasks/{id}/convert-to-project":                             scopeTask,
	"POST /api/workspaces":                                                scopeGlobal,
	"POST /api/workspaces/{id}/apps":                                      scopeWorkspace,
	"POST /api/workspaces/{id}/backgrounds":                               scopeWorkspace,
	"POST /api/workspaces/{id}/badges":                                    scopeWorkspace,
	"POST /api/workspaces/{id}/departments":                               scopeWorkspace,
	"POST /api/workspaces/{id}/bans":                                      scopeWorkspace,
	"POST /api/workspaces/{id}/deactivated/{userId}":                      scopeWorkspace,
	"POST /api/workspaces/{id}/boards":                                    scopeWorkspace,
	"POST /api/workspaces/{id}/bots":                                      scopeWorkspace,
	"POST /api/workspaces/{id}/bots/add":                                  scopeWorkspace,
	"POST /api/workspaces/{id}/bots/{botId}/avatar":                       scopeWorkspace,
	"POST /api/workspaces/{id}/bots/{botId}/token":                        scopeWorkspace,
	"POST /api/workspaces/{id}/categories":                                scopeWorkspace,
	"POST /api/workspaces/{id}/events":                                    scopeWorkspace,
	"POST /api/workspaces/{id}/files":                                     scopeWorkspace,
	"POST /api/workspaces/{id}/freebusy/suggest":                          scopeWorkspace,
	"POST /api/workspaces/{id}/integrations/gptunnel":                     scopeWorkspace,
	"POST /api/workspaces/{id}/invites":                                   scopeWorkspace,
	"POST /api/workspaces/{id}/invites/email":                             scopeWorkspace,
	"POST /api/workspaces/{id}/invites/lookup":                            scopeWorkspace,
	"POST /api/workspaces/{id}/join":                                      scopeAdmission,
	"POST /api/workspaces/{id}/members":                                   scopeWorkspace,
	"POST /api/workspaces/{id}/members/{userId}/promote":                  scopeWorkspace,
	"POST /api/workspaces/{id}/roles":                                     scopeWorkspace,
	"POST /api/workspaces/{id}/rooms":                                     scopeWorkspace,
	"POST /api/workspaces/{id}/rooms/temp":                                scopeWorkspace,
	"POST /api/workspaces/{id}/sip/test":                                  scopeWorkspace,
	"POST /api/workspaces/{id}/sip/extensions":                            scopeWorkspace,
	"POST /api/workspaces/{id}/sip/groups":                                scopeWorkspace,
	"POST /api/workspaces/{id}/sip/ivr":                                   scopeWorkspace,
	"PATCH /api/workspaces/{id}/sip/extensions/{eid}":                     scopeWorkspace,
	"PATCH /api/workspaces/{id}/sip/groups/{gid}":                         scopeWorkspace,
	"PATCH /api/workspaces/{id}/sip/ivr/{mid}":                            scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/extensions/{eid}":                    scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/groups/{gid}":                        scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/ivr/{mid}":                           scopeWorkspace,
	"POST /api/workspaces/{id}/ai/check":                                  scopeWorkspace,
	"POST /api/workspaces/{id}/smart-tasks":                               scopeWorkspace,
	"POST /api/workspaces/{id}/sounds":                                    scopeWorkspace,
	"POST /api/workspaces/{id}/sticker-packs":                             scopeWorkspace,
	"PUT /api/admin/users/{id}/storage-quota":                             scopeAdmin,
	"PUT /api/admin/workspaces/{id}/plan":                                 scopeAdmin,
	"PUT /api/admin/workspaces/{id}/suspension":                           scopeAdmin,
	"PUT /api/admin/workspaces/{id}/upload-limits":                        scopeAdmin,
	"PUT /api/boards/{id}/permissions":                                    scopeBoard,
	"POST /api/boards/{id}/take-over":                                     scopeBoard,
	"PUT /api/boards/{id}/position":                                       scopeBoard,
	"PUT /api/boards/{id}/favorite":                                       scopeBoard,
	"PUT /api/boards/{id}/projects/{sid}/documents/order":                 scopeBoard,
	"PUT /api/boards/{id}/projects/{sid}/favorite":                        scopeBoard,
	"PUT /api/boards/{id}/hidden":                                         scopeBoard,
	"PUT /api/bots/me/commands":                                           scopeMachine,
	"PUT /api/bots/me/webhook":                                            scopeMachine,
	"PUT /api/events/{id}/rsvp":                                           scopeEvent,
	"POST /api/events/{id}/comments":                                      scopeEvent,
	"PUT /api/me/caldav":                                                  scopeGlobal,
	"PUT /api/me/sticker-packs/order":                                     scopeGlobal,
	"PUT /api/me/sticker-packs/{id}":                                      scopeGlobal,
	"PUT /api/messages/{id}/embeds-hidden":                                scopeMessage,
	"PUT /api/messages/{id}/pin":                                          scopeMessage,
	"PUT /api/messages/{id}/reactions/{emoji}":                            scopeMessage,
	"PUT /api/rooms/{id}/notifications":                                   scopeRoom,
	"PUT /api/rooms/{id}/permissions":                                     scopeRoom,
	"PUT /api/rooms/{id}/read":                                            scopeRoom,
	"PUT /api/sticker-packs/{id}/stickers/{sid}":                          scopePack,
	"PUT /api/tasks/{id}/approvers":                                       scopeTask,
	"PUT /api/tasks/{id}/assignees":                                       scopeTask,
	"PUT /api/tasks/{id}/read":                                            scopeTask,
	"GET /api/tasks/{id}/keys":                                            scopeTask,
	"PUT /api/tasks/{id}/relations":                                       scopeTask,
	"PUT /api/tasks/{id}/subscription":                                    scopeTask,
	"PUT /api/tasks/{id}/watchers":                                        scopeTask,
	"PUT /api/users/{id}/note":                                            scopeGlobal,
	"PUT /api/workspace-apps/{appId}/position":                            scopeApp,
	"PUT /api/workspaces/{id}/members/{userId}/badge":                     scopeWorkspace,
	"PUT /api/workspaces/{id}/members/{userId}/department":                scopeWorkspace,
	"PUT /api/workspaces/{id}/members/{userId}/roles":                     scopeWorkspace,
	"PUT /api/workspaces/{id}/notifications":                              scopeWorkspace,
	"PUT /api/workspaces/{id}/roles/order":                                scopeWorkspace,
	"PUT /api/workspaces/{id}/rooms/order":                                scopeWorkspace,
	"PUT /api/workspaces/{id}/sip/inbound":                                scopeWorkspace,
	"PUT /api/workspaces/{id}/sip/recording":                              scopeWorkspace,
	"PUT /api/workspaces/{id}/sip/policy":                                 scopeWorkspace,
	"PUT /api/workspaces/{id}/sip/schedule":                               scopeWorkspace,
	"GET /api/workspaces/{id}/sip/journal":                                scopeWorkspace,
	"GET /api/workspaces/{id}/sip/journal/{cid}":                          scopeWorkspace,
	"POST /api/workspaces/{id}/sip/journal/seen":                          scopeWorkspace,
	"GET /api/workspaces/{id}/sip/contacts":                               scopeWorkspace,
	"POST /api/workspaces/{id}/sip/contacts":                              scopeWorkspace,
	"GET /api/workspaces/{id}/sip/contacts/export.csv":                    scopeWorkspace,
	"POST /api/workspaces/{id}/sip/contacts/import":                       scopeWorkspace,
	"GET /api/workspaces/{id}/sip/contacts/{cid}":                         scopeWorkspace,
	"PATCH /api/workspaces/{id}/sip/contacts/{cid}":                       scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/contacts/{cid}":                      scopeWorkspace,
	"POST /api/workspaces/{id}/sip/calls":                                 scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/calls/{cid}":                         scopeWorkspace,
	"POST /api/sip/inbound/{cid}/accept":                                  scopeGlobal,
	"POST /api/sip/inbound/{cid}/decline":                                 scopeGlobal,
	"POST /api/sip/inbound/{cid}/join":                                    scopeGlobal,
	"DELETE /api/sip/inbound/{cid}":                                       scopeGlobal,
	"POST /api/workspaces/{id}/sip/calls/{cid}/transfer":                  scopeWorkspace,
	"DELETE /api/workspaces/{id}/sip/calls/{cid}/transfer":                scopeWorkspace,
	"PUT /api/workspaces/{id}/sip":                                        scopeWorkspace,
	"PUT /api/workspaces/{id}/ai":                                         scopeWorkspace,
	// Boards 2.0 (ADR-0058).
	"GET /api/workspaces/{id}/board-categories":  scopeWorkspace,
	"POST /api/workspaces/{id}/board-categories": scopeWorkspace,
	// A person's own folders and placement of boards (ADR-0180).
	"POST /api/workspaces/{id}/boards/favorite-folders":         scopeWorkspace,
	"PATCH /api/workspaces/{id}/boards/favorite-folders/{fid}":  scopeWorkspace,
	"DELETE /api/workspaces/{id}/boards/favorite-folders/{fid}": scopeWorkspace,
	"PUT /api/workspaces/{id}/boards/placements":                scopeWorkspace,
	// A person's own folders of pinned projects (ADR-0184 addendum).
	"POST /api/workspaces/{id}/boards/project-folders":         scopeWorkspace,
	"PATCH /api/workspaces/{id}/boards/project-folders/{fid}":  scopeWorkspace,
	"DELETE /api/workspaces/{id}/boards/project-folders/{fid}": scopeWorkspace,
	// Saved task searches (ADR-0139).
	"GET /api/workspaces/{id}/task-searches":            scopeWorkspace,
	"POST /api/workspaces/{id}/task-searches":           scopeWorkspace,
	"PATCH /api/workspaces/{id}/task-searches/{sid}":    scopeWorkspace,
	"DELETE /api/workspaces/{id}/task-searches/{sid}":   scopeWorkspace,
	"PUT /api/workspaces/{id}/boards/order":             scopeWorkspace,
	"PUT /api/workspaces/{id}/boards/favorites":         scopeWorkspace,
	"PUT /api/workspaces/{id}/boards/project-favorites": scopeWorkspace,
	"PATCH /api/board-categories/{id}":                  scopeBoardCategory,
	"DELETE /api/board-categories/{id}":                 scopeBoardCategory,
	"POST /api/tasks/{id}/checklists":                   scopeTask,
	"PATCH /api/checklists/{id}":                        scopeChecklist,
	"DELETE /api/checklists/{id}":                       scopeChecklist,
	"POST /api/checklists/{id}/items":                   scopeChecklist,
	"PATCH /api/checklist-items/{id}":                   scopeChecklistItem,
	"DELETE /api/checklist-items/{id}":                  scopeChecklistItem,
	"POST /api/checklist-items/{id}/convert":            scopeChecklistItem,
	"POST /api/tasks/{id}/milestones":                   scopeTask,
	"PATCH /api/task-milestones/{id}":                   scopeTaskMilestone,
	"DELETE /api/task-milestones/{id}":                  scopeTaskMilestone,
	"GET /api/boards/{id}/webhook":                      scopeBoard,
	"PUT /api/boards/{id}/webhook":                      scopeBoard,
	"DELETE /api/boards/{id}/webhook":                   scopeBoard,
	"POST /api/boards/{id}/webhook/ping":                scopeBoard,
	// Automations (ADR-0060). The repository delivery is public like POST /api/rtc/webhook:
	// no session, the hosting signs it with the board's secret.
	"GET /api/boards/{id}/rules":  scopeBoard,
	"POST /api/boards/{id}/rules": scopeBoard,
	"PATCH /api/rules/{id}":       scopeRule,
	"DELETE /api/rules/{id}":      scopeRule,
	"POST /api/rules/{id}/test":   scopeRule,
	"GET /api/rules/{id}/runs":    scopeRule,
	"GET /api/boards/{id}/git":    scopeBoard,
	"PUT /api/boards/{id}/git":    scopeBoard,
	"DELETE /api/boards/{id}/git": scopeBoard,
	"PATCH /api/boards/{id}/git":  scopeBoard, // the GitLab backlink (board task #101)
	// Releases (board task #101): CI posts with a bot token; EDIT_TASKS on the board.
	"POST /api/boards/{id}/releases":       scopeBoard,
	"GET /api/boards/{id}/releases":        scopeBoard,
	"POST /api/git/boards/{id}/{provider}": scopePublic,
	// Disk (ADR-0094 §7). The public link routes are anonymous like public forms; the handler
	// applies auth.CheckPublicCapability of the link's workspace.
	"GET /api/workspaces/{id}/disk/items":               scopeWorkspace,
	"POST /api/workspaces/{id}/disk/folders":            scopeWorkspace,
	"POST /api/workspaces/{id}/disk/upload":             scopeWorkspace,
	"POST /api/workspaces/{id}/disk/trash/empty":        scopeWorkspace,
	"GET /api/workspaces/{id}/disk/usage":               scopeWorkspace,
	"GET /api/workspaces/{id}/disk/activity":            scopeWorkspace,
	"GET /api/workspaces/{id}/audit":                    scopeWorkspace,
	"GET /api/workspaces/{id}/recording-log":            scopeWorkspace,
	"GET /api/rooms/{id}/conversations":                 scopeRoom,
	"GET /api/conversations/{id}":                       scopeConversation,
	"GET /api/conversations/{id}/remarks/{rid}/audio":   scopeConversation,
	"DELETE /api/conversations/{id}":                    scopeConversation,
	"POST /api/conversations/{id}/remarks/{rid}/hide":   scopeConversation, // ADR-0200 §7
	"DELETE /api/conversations/{id}/remarks/{rid}/hide": scopeConversation,
	"GET /api/conversations/{id}/remarks/{rid}/hidden":  scopeConversation,
	"GET /api/conversations/{id}/audio":                 scopeConversation, // ADR-0200 §8: a migrated meeting recording's file
	"POST /api/conversations/search":                    scopeAggregate,    // ADR-0186: the RAG workspaces of the caller (workspace_id: one of them)
	"POST /api/conversations/ask":                       scopeAggregate,    // ADR-0186 step 2: the caller's RAG workspace (workspace_id: one of them)
	"GET /api/workspaces/{id}/disk/settings":            scopeWorkspace,
	"PUT /api/workspaces/{id}/disk/settings":            scopeWorkspace,
	"GET /api/disk/items/{id}":                          scopeDiskItem,
	"PATCH /api/disk/items/{id}":                        scopeDiskItem,
	"DELETE /api/disk/items/{id}":                       scopeDiskItem,
	"POST /api/disk/items/{id}/trash":                   scopeDiskItem,
	"POST /api/disk/items/{id}/restore":                 scopeDiskItem,
	"GET /api/disk/items/{id}/path":                     scopeDiskItem,
	"GET /api/disk/items/{id}/activity":                 scopeDiskItem,
	"GET /api/disk/items/{id}/permissions":              scopeDiskItem,
	"PUT /api/disk/items/{id}/permissions":              scopeDiskItem,
	"POST /api/disk/items/{id}/take-over":               scopeDiskItem,
	"POST /api/disk/items/{id}/link":                    scopeDiskItem,
	"PATCH /api/disk/items/{id}/link":                   scopeDiskItem,
	"DELETE /api/disk/items/{id}/link":                  scopeDiskItem,
	"GET /api/public/disk/{code}":                       scopePublic,
	"POST /api/public/disk/{code}/unlock":               scopePublic,
	"GET /api/public/disk/{code}/content":               scopePublic,
	"GET /api/public/disk/{code}/thumbnail":             scopePublic,
	"GET /api/public/disk/{code}/office":                scopePublic,
	"GET /api/public/disk/{code}/items":                 scopePublic,
	"GET /api/public/disk/{code}/items/{id}/content":    scopePublic,
	"GET /api/public/disk/{code}/items/{id}/thumbnail":  scopePublic,
	"GET /api/public/disk/{code}/archive":               scopePublic,
	"POST /api/workspaces/{id}/disk/import":             scopeWorkspace,
	// CBF-343: a member's archive. The ticket GET is the issuer's one-time capability: the
	// handler installs the issuer's policy (disk.Service.Policy) and resolves the rights again.
	"POST /api/workspaces/{id}/disk/archive": scopeWorkspace,
	"GET /api/disk/archive/{ticket}":         scopePublic,
	// Office editing (ADR-0143): the config resolves its target from ?item= / ?file=
	// (scopeOffice); the file and callback URLs are the Document Server's, authenticated by our
	// URL token and its JWT.
	"GET /api/office/capabilities":             scopeAggregate,
	"GET /api/office/config":                   scopeOffice,
	"POST /api/disk/items/{id}/office/convert": scopeDiskItem,
	"POST /api/disk/items/{id}/office/upgrade": scopeDiskItem,
	"POST /api/workspaces/{id}/office/convert": scopeWorkspace,
	"POST /api/workspaces/{id}/office/create":  scopeWorkspace,
	"GET /api/office/file/{token}":             scopePublic,
	"POST /api/office/callback/{token}":        scopePublic,
	// Wiki (ADR-0096 §8). The sync socket authenticates in-band (the token frame, like the
	// gateway) and applies the workspace policy itself (wiki.Authenticator); the public link
	// routes are anonymous like the Disk's, with auth.CheckPublicCapability in the handler.
	"GET /api/workspaces/{id}/wiki/pages":        scopeWorkspace,
	"POST /api/workspaces/{id}/wiki/pages":       scopeWorkspace,
	"GET /api/workspaces/{id}/wiki/templates":    scopeWorkspace,
	"POST /api/workspaces/{id}/wiki/trash/empty": scopeWorkspace,
	"GET /api/workspaces/{id}/wiki/activity":     scopeWorkspace,
	"GET /api/workspaces/{id}/wiki/settings":     scopeWorkspace,
	"PUT /api/workspaces/{id}/wiki/settings":     scopeWorkspace,
	"GET /api/workspaces/{id}/wiki/page-info":    scopeWorkspace,
	"GET /api/wiki/pages/{id}":                   scopeWikiPage,
	"PATCH /api/wiki/pages/{id}":                 scopeWikiPage,
	"DELETE /api/wiki/pages/{id}":                scopeWikiPage,
	"POST /api/wiki/pages/{id}/trash":            scopeWikiPage,
	"POST /api/wiki/pages/{id}/restore":          scopeWikiPage,
	"POST /api/wiki/pages/{id}/template":         scopeWikiPage,
	"GET /api/wiki/pages/{id}/content":           scopeWikiPage,
	"PUT /api/wiki/pages/{id}/content":           scopeWikiPage,
	"GET /api/wiki/pages/{id}/path":              scopeWikiPage,
	"GET /api/wiki/pages/{id}/activity":          scopeWikiPage,
	"GET /api/wiki/pages/{id}/permissions":       scopeWikiPage,
	"PUT /api/wiki/pages/{id}/permissions":       scopeWikiPage,
	"POST /api/wiki/pages/{id}/take-over":        scopeWikiPage,
	"POST /api/wiki/pages/{id}/link":             scopeWikiPage,
	"DELETE /api/wiki/pages/{id}/link":           scopeWikiPage,
	"GET /api/wiki/pages/{id}/versions":          scopeWikiPage,
	"GET /api/wiki/pages/{id}/versions/{vid}":    scopeWikiPage,
	"POST /api/wiki/pages/{id}/files":            scopeWikiPage,
	// Page comments (CBF-302): the page's workspace; {cid} rides along {id}.
	"GET /api/wiki/pages/{id}/comments":                  scopeWikiPage,
	"POST /api/wiki/pages/{id}/comments":                 scopeWikiPage,
	"PATCH /api/wiki/pages/{id}/comments/{cid}":          scopeWikiPage,
	"DELETE /api/wiki/pages/{id}/comments/{cid}":         scopeWikiPage,
	"POST /api/wiki/pages/{id}/comments/{cid}/resolve":   scopeWikiPage,
	"POST /api/wiki/pages/{id}/comments/{cid}/unresolve": scopeWikiPage,
	// CBF-303: the page's subscriptions and its read mark.
	"GET /api/wiki/pages/{id}/subscribers":          scopeWikiPage,
	"PUT /api/wiki/pages/{id}/subscribers/{uid}":    scopeWikiPage,
	"DELETE /api/wiki/pages/{id}/subscribers/{uid}": scopeWikiPage,
	"PUT /api/wiki/pages/{id}/read":                 scopeWikiPage,
	"GET /api/wiki/pages/{id}/sync":                 scopePublic,
	"GET /api/public/wiki/{code}":                   scopePublic,
	"GET /api/public/wiki/{code}/state":             scopePublic,
	"GET /api/public/wiki/{code}/files/{fileId}":    scopePublic,
	"GET /api/public/wiki/{code}/comments":          scopePublic, // CBF-302: anonymous, the link is the credential
	// Canvas (ADR-0126 §7). The sync socket authenticates in-band like the Wiki's.
	"GET /api/workspaces/{id}/canvas/items":        scopeWorkspace,
	"POST /api/workspaces/{id}/canvas/items":       scopeWorkspace,
	"POST /api/workspaces/{id}/canvas/trash/empty": scopeWorkspace,
	"GET /api/workspaces/{id}/canvas/activity":     scopeWorkspace,
	"GET /api/workspaces/{id}/canvas/settings":     scopeWorkspace,
	"PUT /api/workspaces/{id}/canvas/settings":     scopeWorkspace,
	"GET /api/canvas/items/{id}":                   scopeCanvasItem,
	"PATCH /api/canvas/items/{id}":                 scopeCanvasItem,
	"DELETE /api/canvas/items/{id}":                scopeCanvasItem,
	"POST /api/canvas/items/{id}/trash":            scopeCanvasItem,
	"POST /api/canvas/items/{id}/restore":          scopeCanvasItem,
	"GET /api/canvas/items/{id}/path":              scopeCanvasItem,
	"GET /api/canvas/items/{id}/activity":          scopeCanvasItem,
	"GET /api/canvas/items/{id}/permissions":       scopeCanvasItem,
	"PUT /api/canvas/items/{id}/permissions":       scopeCanvasItem,
	"POST /api/canvas/items/{id}/take-over":        scopeCanvasItem,
	"GET /api/canvas/items/{id}/versions":          scopeCanvasItem,
	"GET /api/canvas/items/{id}/versions/{vid}":    scopeCanvasItem,
	"GET /api/canvas/items/{id}/sync":              scopePublic,
	// Canvas comments (ADR-0127 wave 4).
	"GET /api/canvas/items/{id}/comments":                scopeCanvasItem,
	"POST /api/canvas/items/{id}/comments":               scopeCanvasItem,
	"GET /api/canvas/items/{id}/comments/mention-access": scopeCanvasItem,
	"PATCH /api/canvas/comments/{id}":                    scopeCanvasComment,
	"DELETE /api/canvas/comments/{id}":                   scopeCanvasComment,
	// Canvas public link (ADR-0127 wave 5): managed by people of the canvas's workspace; the
	// public name and the anonymous receive-only socket take no session at all.
	"GET /api/canvas/items/{id}/link":    scopeCanvasItem,
	"POST /api/canvas/items/{id}/link":   scopeCanvasItem,
	"DELETE /api/canvas/items/{id}/link": scopeCanvasItem,
	"POST /api/canvas/items/{id}/files":  scopeCanvasItem,
	"GET /api/public/canvas/{code}":      scopePublic,
	"GET /api/public/canvas/{code}/sync": scopePublic,
	// Balance billing (ADR-0080 v5). The provider webhook is public like POST /api/rtc/webhook
	// (signed body, no session); the return page only redirects into the app.
	"GET /api/workspaces/{id}/billing":                                        scopeBilling,
	"POST /api/workspaces/{id}/billing/quote":                                 scopeBilling,
	"POST /api/workspaces/{id}/billing/activate":                              scopeBilling,
	"POST /api/workspaces/{id}/billing/stop":                                  scopeBilling,
	"POST /api/workspaces/{id}/billing/change-plan":                           scopeBilling,
	"POST /api/workspaces/{id}/billing/resume":                                scopeBilling,
	"GET /api/workspaces/{id}/billing/payer":                                  scopeBilling,
	"PUT /api/workspaces/{id}/billing/payer":                                  scopeBilling,
	"GET /api/workspaces/{id}/billing/payer-schema":                           scopeBilling,
	"POST /api/workspaces/{id}/billing/topups":                                scopeBilling,
	"GET /api/workspaces/{id}/billing/checkouts/{cid}":                        scopeBilling,
	"GET /api/workspaces/{id}/billing/auto-topup":                             scopeBilling,
	"PUT /api/workspaces/{id}/billing/auto-topup":                             scopeBilling,
	"DELETE /api/workspaces/{id}/billing/auto-topup":                          scopeBilling,
	"GET /api/workspaces/{id}/billing/payment-methods":                        scopeBilling,
	"DELETE /api/workspaces/{id}/billing/payment-methods/{pmId}":              scopeBilling,
	"POST /api/workspaces/{id}/billing/saved-method-topups":                   scopeBilling,
	"GET /api/workspaces/{id}/billing/saved-method-topups/{tid}":              scopeBilling,
	"GET /api/workspaces/{id}/billing/ledger":                                 scopeBilling,
	"GET /api/workspaces/{id}/billing/payments":                               scopeBilling,
	"GET /api/admin/billing/accounts":                                         scopeAdmin,
	"GET /api/admin/billing/accounts/{id}":                                    scopeAdmin,
	"GET /api/admin/billing/accounts/{id}/ledger":                             scopeAdmin,
	"GET /api/admin/billing/payments":                                         scopeAdmin,
	"GET /api/admin/billing/refunds":                                          scopeAdmin,
	"GET /api/admin/billing/disputes":                                         scopeAdmin,
	"GET /api/admin/billing/events":                                           scopeAdmin,
	"POST /api/admin/billing/workspaces/{id}/enable":                          scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/manual-credits":                    scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/manual-credits/{creditId}/reverse": scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/admin-debit":                       scopeAdmin,
	"POST /api/admin/billing/payments/{id}/refunds":                           scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/hold":                              scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/reconcile":                         scopeAdmin,
	"POST /api/admin/billing/auto-topup/reconcile":                            scopeAdmin,
	"PUT /api/admin/billing/accounts/{id}/discount":                           scopeAdmin,
	"PUT /api/admin/billing/accounts/{id}/custom-plan":                        scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/plan":                              scopeAdmin,
	"GET /api/admin/billing/prices":                                           scopeAdmin,
	"POST /api/admin/billing/prices":                                          scopeAdmin,
	"POST /api/admin/billing/test-clock":                                      scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/market":                            scopeAdmin,
	"GET /api/admin/billing/providers":                                        scopeAdmin,
	"PUT /api/admin/billing/providers/{provider}":                             scopeAdmin,
	"GET /api/admin/billing/issues":                                           scopeAdmin,
	"POST /api/admin/billing/issues/{id}/import":                              scopeAdmin,
	"POST /api/admin/billing/issues/{id}/dismiss":                             scopeAdmin,
	"POST /api/admin/billing/accounts/{id}/charges/{attemptId}/check":         scopeAdmin,
	"POST /api/admin/billing/payments/{id}/chargebacks":                       scopeAdmin,
	"POST /api/admin/billing/disputes/{id}/close":                             scopeAdmin,
	"POST /api/billing/stripe/webhook":                                        scopePublic,
	"POST /api/billing/tochka/webhook":                                        scopePublic,
	"POST /api/billing/tochkapay/webhook":                                     scopePublic,
	"GET /api/billing/public/offers":                                          scopePublic,
	"GET /api/billing/return":                                                 scopePublic,
	// ADR-0111: a member lets a bot act on their behalf
	"GET /api/workspaces/{id}/bots/{botId}":                                scopeWorkspace,
	"PUT /api/workspaces/{id}/bots/{botId}/delegations/{userId}":           scopeWorkspace,
	"DELETE /api/workspaces/{id}/bots/{botId}/delegations/{userId}":        scopeWorkspace,
	"POST /api/workspaces/{id}/bots/{botId}/delegation-invites":            scopeWorkspace,
	"DELETE /api/workspaces/{id}/bots/{botId}/delegation-invites/{userId}": scopeWorkspace,
	// MCP for bots (CBF-48): the endpoint itself reads and writes nothing; every tool's REST
	// call goes through this gate again with its own route and scope.
	"/api/mcp": scopePublic,
	"/mcp":     scopePublic, // the same endpoint at the short address (CBF-183)
	// Its signed file URLs (CBF-185/187): the replayed REST call is gated with its own route and scope.
	"GET /api/mcp/file/{token}":    scopePublic,
	"POST /api/mcp/upload/{token}": scopePublic,
	// MCP without a bot (ADR-0158): the OAuth server of the endpoint. Metadata, registration and
	// token are public (no ambient credential); the consent routes authenticate the person's app
	// session themselves (local authority, the browser that started the request).
	"GET /.well-known/oauth-protected-resource":             scopePublic,
	"GET /.well-known/oauth-protected-resource/api/mcp":     scopePublic,
	"GET /.well-known/oauth-protected-resource/mcp":         scopePublic,
	"OPTIONS /.well-known/oauth-protected-resource/mcp":     scopePublic,
	"GET /.well-known/oauth-authorization-server":           scopePublic,
	"OPTIONS /.well-known/oauth-protected-resource":         scopePublic,
	"OPTIONS /.well-known/oauth-protected-resource/api/mcp": scopePublic,
	"OPTIONS /.well-known/oauth-authorization-server":       scopePublic,
	"POST /api/mcp/oauth/register":                          scopePublic,
	"OPTIONS /api/mcp/oauth/register":                       scopePublic,
	"GET /api/mcp/oauth/authorize":                          scopePublic,
	"POST /api/mcp/oauth/token":                             scopePublic,
	"OPTIONS /api/mcp/oauth/token":                          scopePublic,
	"POST /api/mcp/oauth/revoke":                            scopePublic,
	"OPTIONS /api/mcp/oauth/revoke":                         scopePublic,
	"POST /api/mcp/oauth/requests/{request}/bind":           scopePublic,
	"POST /api/mcp/oauth/requests/{request}/decision":       scopePublic,
	// Report and block users (ADR-0154): blocks are the account's own; a report names its
	// workspace in the body (the handler checks it through the resolver, like POST /api/dms).
	"GET /api/me/blocked-users":                            scopeGlobal,
	"POST /api/me/blocked-users/{id}":                      scopeGlobal,
	"DELETE /api/me/blocked-users/{id}":                    scopeGlobal,
	"POST /api/reports":                                    scopeGlobal,
	"GET /api/workspaces/{id}/reports":                     scopeWorkspace,
	"POST /api/workspaces/{id}/reports/{reportId}/resolve": scopeWorkspace,
	// The inbox ✕ (CBF-155, ADR-0163): writes only the caller's own dismissal rows and reads
	// nothing back, so no workspace is opened by it.
	"POST /api/me/inbox/dismiss": scopeGlobal,
	// «Прочитать всё» of the task inbox (ADR-0176): only the caller's own subscription rows.
	"POST /api/me/inbox/read": scopeGlobal,
	// Two-factor authentication (ADR-0178): the second sign-in step is public (the challenge
	// authenticates it); the factor is the account's, outside workspaces (open to a member a
	// workspace locked out); the operator reset is product administration.
	"POST /api/auth/login/two-factor":             scopePublic,
	"GET /api/me/two-factor":                      scopeGlobal,
	"POST /api/me/two-factor/setup":               scopeGlobal,
	"POST /api/me/two-factor/confirm":             scopeGlobal,
	"POST /api/me/two-factor/recovery-codes":      scopeGlobal,
	"POST /api/me/two-factor/disable":             scopeGlobal,
	"DELETE /api/admin/users/{id}/two-factor":     scopeAdmin,
	"GET /api/workspaces/{id}/two-factor/summary": scopeWorkspace,
}

// identityGate classifies and checks every private route. planActive refuses the routes of
// planInactiveRoutes in a workspace in the restricted mode (plans.Service.CheckActive; nil: none).
func identityGate(q *sqlc.Queries, a *auth.Service, planActive func(ctx context.Context, ws uuid.UUID, action string) error, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := auth.MustFromContext(r.Context())
		scope, ok := identityRoutes[r.Pattern]
		if !ok {
			httpx.WriteError(w, r, httpx.Forbidden("unclassified identity route"))
			return
		}
		// Public catalog metadata is safe for scoped sessions, like the aggregate pack list.
		if r.Pattern == "GET /api/sticker-packs/{id}" && strings.EqualFold(r.PathValue("id"), builtinstickers.PackID()) {
			scope = scopeAggregate
		}
		op := identitypolicy.WorkspaceWrite
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			op = identitypolicy.WorkspaceRead
		}
		if scope == scopeBilling || billingRecoveryRoutes[r.Pattern] {
			// The recovery scope of the owner and of BILLING_TOPUP / MANAGE holders stays open under a
			// billing suspension (ADR-0080 §12, ADR-0087).
			op = identitypolicy.BillingWrite
			if r.Method == http.MethodGet || r.Method == http.MethodHead {
				op = identitypolicy.BillingRead
			}
		}
		ctx := a.WithPolicy(r.Context(), id, op)
		r = r.WithContext(ctx)
		// The typed file handler checks every live reference with this exact policy
		// context; the source workspace is not the only possible reading authority.
		if scope == scopeFile && (r.Method == http.MethodGet || r.Method == http.MethodHead) {
			next.ServeHTTP(w, r)
			return
		}
		if scope == scopeOffice {
			if r.URL.Query().Get("item") == "" {
				next.ServeHTTP(w, r) // ?file=: the handler's files.CanRead checks every reference
				return
			}
			scope = scopeDiskItem
		}
		var err error
		mutation := auth.MutationOptions{}
		switch scope {
		case scopeGlobal:
			mutation.Global, mutation.ExclusiveUser = true, true
			if !id.IsBot {
				err = a.CheckGlobal(ctx, id, identitypolicy.GlobalRead)
			}
		case scopeAdmin:
			mutation.Admin, mutation.Global, mutation.ExclusiveUser = true, true, true
			mutation.ExclusiveWorkspace = true
			if strings.Contains(r.Pattern, "/workspaces/{id}") {
				mutation.Workspace, _ = httpx.PathUUID(r, "id", "workspace") // handler validates the ID after authority
			}
			err = a.CheckGlobal(ctx, id, identitypolicy.ProductAdmin)
		case scopeProfile, scopeAggregate:
			if id.ForMember {
				err = auth.ErrOnBehalfRoute // ADR-0111: a member's consent is for one workspace, not their account
			} else if id.Principal.Authority == identitypolicy.Recovery {
				err = httpx.Coded(403, v1.ErrorCode_ERROR_CODE_RECOVERY_ONLY, "recovery only")
			}
		case scopeMachine:
			mutation.Global, mutation.ExclusiveUser = true, true
			if !id.IsBot {
				err = auth.ErrBotNotAllowed
			}
		case scopeAdmission:
			mutation.Admission, mutation.ExclusiveWorkspace = true, true
			mutation.OpenAdmission = r.PathValue("code") == ""
			var ws uuid.UUID
			if r.PathValue("code") != "" {
				row, e := q.GetInviteByCode(ctx, r.PathValue("code"))
				ws, err = row.WorkspaceID, e
				if db.IsNotFound(err) {
					err = auth.ErrInviteInvalid()
				}
			} else {
				ws, err = httpx.PathUUID(r, "id", "workspace")
			}
			if err == nil {
				mutation.Workspace = ws
				if r.PathValue("code") != "" {
					err = a.CheckGlobal(ctx, id, identitypolicy.GlobalWrite)
				} else {
					err = a.CheckAdmission(ctx, id, ws)
				}
			}
		case scopePublic:
		case scopeVoice:
			if !id.IsBot && id.Principal.Authority == identitypolicy.Recovery {
				err = a.CheckGlobal(ctx, id, identitypolicy.GlobalWrite)
			}
		default:
			var ws uuid.UUID
			ws, err = identityTarget(r, q, scope)
			mutation.Workspace = ws
			mutation.Global = ws == uuid.Nil
			mutation.ExclusiveUser = ws == uuid.Nil
			mutation.ExclusiveWorkspace = scope == scopeWorkspace || scope == scopeBilling
			mutation.Billing = scope == scopeBilling
			if strings.HasSuffix(r.Pattern, "/members/{userId}/birthday") {
				mutation.TargetUser, err = httpx.PathUUID(r, "userId", "user")
			}
			if r.PathValue("botId") != "" {
				mutation.TargetUser, err = httpx.PathUUID(r, "botId", "bot")
			}
			if db.IsNotFound(err) {
				err = httpx.NotFound("resource")
			}
			if err == nil {
				if ws == uuid.Nil {
					if !id.IsBot {
						err = a.CheckGlobal(ctx, id, identitypolicy.GlobalRead)
					}
				} else {
					err = a.CheckWorkspace(ctx, id, ws, op)
				}
			}
		}
		if action, ok := planInactiveRoutes[r.Pattern]; ok && err == nil && planActive != nil && mutation.Workspace != uuid.Nil {
			err = planActive(ctx, mutation.Workspace, action) // the restricted mode (ADR-0086 amendment)
		}
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if r.Method != http.MethodGet && r.Method != http.MethodHead && r.Method != http.MethodOptions && scope != scopePublic {
			r = r.WithContext(a.WithMutation(ctx, id, mutation))
		}
		next.ServeHTTP(w, r)
	})
}

func identityTarget(r *http.Request, q *sqlc.Queries, sc identityScope) (uuid.UUID, error) {
	if sc == scopeForm {
		return q.GetBoardFormWorkspace(r.Context(), r.PathValue("code"))
	}
	ctx := r.Context()
	if sc == scopeCapability {
		row, err := q.GetInviteByCode(ctx, r.PathValue("code"))
		return row.WorkspaceID, err
	}
	raw := r.PathValue("id")
	if sc == scopeApp {
		raw = r.PathValue("appId")
	}
	if r.Pattern == "GET /api/office/config" {
		raw = r.URL.Query().Get("item")
	}
	id, err := uuid.Parse(raw)
	if err != nil {
		return uuid.Nil, httpx.BadRequest("invalid resource id")
	}
	switch sc {
	case scopeWorkspace, scopeBilling:
		return id, nil
	case scopeRoom:
		parent, err := q.GetIdentityRoomParent(ctx, id)
		if parent != nil {
			return *parent, err
		}
		return uuid.Nil, err
	case scopeMessage:
		row, err := q.GetMessage(ctx, id)
		if err != nil {
			return uuid.Nil, err
		}
		parent, err := q.GetIdentityRoomParent(ctx, row.RoomID)
		if parent != nil {
			return *parent, err
		}
		return uuid.Nil, err
	case scopeBoard:
		row, err := q.GetBoard(ctx, id)
		return row.WorkspaceID, err
	case scopeTask:
		row, err := q.GetTaskRow(ctx, id)
		if err != nil {
			return uuid.Nil, err
		}
		board, err := q.GetBoard(ctx, row.BoardID)
		return board.WorkspaceID, err
	case scopeCategory:
		row, err := q.GetCategory(ctx, id)
		return row.WorkspaceID, err
	case scopeBoardCategory:
		row, err := q.GetBoardCategory(ctx, id)
		return row.WorkspaceID, err
	case scopeChecklist:
		return q.GetChecklistWorkspace(ctx, id)
	case scopeChecklistItem:
		return q.GetChecklistItemWorkspace(ctx, id)
	case scopeTaskMilestone:
		return q.GetTaskMilestoneWorkspace(ctx, id)
	case scopeRule:
		return q.GetBoardRuleWorkspace(ctx, id)
	case scopeAchievement:
		row, err := q.GetAchievement(ctx, id)
		return row.WorkspaceID, err
	case scopeDiskItem:
		row, err := q.GetDiskItem(ctx, id)
		return row.WorkspaceID, err
	case scopeWikiPage:
		row, err := q.GetWikiPage(ctx, id)
		return row.WorkspaceID, err
	case scopeCanvasItem:
		row, err := q.GetCanvasItem(ctx, id)
		return row.WorkspaceID, err
	case scopeCanvasComment:
		return q.GetCanvasCommentWorkspace(ctx, id)
	case scopeConversation:
		return q.CrrConversationWorkspace(ctx, id)
	case scopePack:
		row, err := q.GetStickerPack(ctx, id)
		if row.WorkspaceID != nil {
			return *row.WorkspaceID, err
		}
		return uuid.Nil, err
	case scopeSticker:
		row, err := q.GetSticker(ctx, id)
		return row.WorkspaceID, err
	case scopeEvent:
		row, err := q.GetEvent(ctx, id)
		return row.WorkspaceID, err
	case scopeApp:
		row, err := q.GetWorkspaceApp(ctx, id)
		return row.WorkspaceID, err
	case scopeFile:
		row, err := q.GetFile(ctx, id)
		if row.WorkspaceID != nil {
			return *row.WorkspaceID, err
		}
		return uuid.Nil, err
	}
	return uuid.Nil, httpx.Forbidden("unresolved identity scope")
}

// IdentityRouteCovered is used by the runtime route census assertion.
func IdentityRouteCovered(pattern string) bool { _, ok := identityRoutes[pattern]; return ok }

func publicIdentityGate(q *sqlc.Queries, previews *redisx.RateLimiter) func(string, http.Handler) http.Handler {
	return func(pattern string, next http.Handler) http.Handler {
		if pattern != "GET /api/invites/{code}" && pattern != "GET /api/room-invites/{code}" && pattern != "POST /api/room-invites/{code}/join" {
			return next
		}
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if pattern == "GET /api/invites/{code}" && previews != nil {
				if err := previews.Take(r.Context(), httpx.ClientIP(r.Context())); err != nil {
					httpx.WriteError(w, r, err)
					return
				}
			}
			if pattern == "POST /api/room-invites/{code}/join" && auth.IsBotRequest(r) {
				httpx.WriteError(w, r, auth.ErrBotNotAllowed)
				return
			}
			// A join with an account is decided by the guests handler: a fresh local_account
			// principal (CheckGlobal GlobalWrite) and, in an enforced workspace, a current SSO
			// assurance of that session, checked inside its transaction. Account-less joins
			// and previews stay public capabilities refused by an enforced policy here.
			if pattern == "POST /api/room-invites/{code}/join" && auth.HasBearer(r) {
				next.ServeHTTP(w, r)
				return
			}
			var ws uuid.UUID
			var err error
			if pattern == "GET /api/invites/{code}" {
				row, e := q.GetInviteByCode(r.Context(), r.PathValue("code"))
				ws, err = row.WorkspaceID, e
				if db.IsNotFound(err) {
					err = auth.ErrInviteInvalid()
				}
			} else {
				row, e := q.GetRoomInviteByCode(r.Context(), r.PathValue("code"))
				ws, err = row.Workspace.ID, e
			}
			if err == nil {
				err = auth.CheckPublicCapability(r.Context(), q, ws)
			}
			if err != nil {
				if db.IsNotFound(err) {
					err = httpx.NotFound("invite")
				}
				httpx.WriteError(w, r, err)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

// IdentityRouteClass exposes the explicit registry for adversarial route coverage tests.
func IdentityRouteClass(pattern string) string {
	switch identityRoutes[pattern] {
	case scopeGlobal:
		return "global"
	case scopeAdmin:
		return "admin"
	case scopeWorkspace, scopeBilling:
		return "workspace"
	case scopeRoom:
		return "room"
	case scopeMessage:
		return "message"
	case scopeBoard:
		return "board"
	case scopeForm:
		return "form"
	case scopeTask:
		return "task"
	case scopeFile:
		return "file"
	case scopeCategory:
		return "category"
	case scopeBoardCategory:
		return "board_category"
	case scopeChecklist:
		return "checklist"
	case scopeChecklistItem:
		return "checklist_item"
	case scopeTaskMilestone:
		return "task_milestone"
	case scopeRule:
		return "rule"
	case scopePack:
		return "pack"
	case scopeSticker:
		return "sticker"
	case scopeEvent:
		return "event"
	case scopeApp:
		return "app"
	case scopeAchievement:
		return "achievement"
	case scopeDiskItem:
		return "disk_item"
	case scopeWikiPage:
		return "wiki_page"
	case scopeCanvasItem:
		return "canvas_item"
	case scopeCanvasComment:
		return "canvas_comment"
	case scopeOffice:
		return "office"
	case scopeConversation:
		return "conversation"
	default:
		return "specialized"
	}
}
