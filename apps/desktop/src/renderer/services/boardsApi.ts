import { toJson, type MessageInitShape } from '@bufbuild/protobuf';
import {
  AddBoardProjectDocumentRequestSchema,
  BoardCategoryResponseSchema,
  BoardProjectDocumentsResponseSchema,
  ListBoardProjectDocumentsResponseSchema,
  SetBoardProjectDocumentsOrderRequestSchema,
  BoardWebhookPingResponseSchema,
  BoardWebhookResponseSchema,
  ConvertChecklistItemResponseSchema,
  ConvertTaskToProjectRequestSchema,
  ConvertTaskToProjectResponseSchema,
  CreateBoardProjectRequestSchema,
  ListBoardProjectsResponseSchema,
  UpdateBoardProjectRequestSchema,
  CreateTaskMilestoneRequestSchema,
  TaskMilestoneResponseSchema,
  UpdateTaskMilestoneRequestSchema,
  CreateBoardCategoryRequestSchema,
  CreateTaskChecklistItemRequestSchema,
  CreateTaskChecklistRequestSchema,
  ListBoardCategoriesResponseSchema,
  SetBoardOrderRequestSchema,
  SetBoardFavoritesRequestSchema,
  SetBoardPlacementsRequestSchema,
  SetBoardProjectFavoritesRequestSchema,
  BoardFavoriteFolderResponseSchema,
  CreateBoardFavoriteFolderRequestSchema,
  UpdateBoardFavoriteFolderRequestSchema,
  BoardProjectFolderResponseSchema,
  CreateBoardProjectFolderRequestSchema,
  UpdateBoardProjectFolderRequestSchema,
  SetBoardOrderResponseSchema,
  SetBoardWebhookRequestSchema,
  TaskChecklistResponseSchema,
  UpdateBoardCategoryRequestSchema,
  UpdateTaskChecklistItemRequestSchema,
  UpdateTaskChecklistRequestSchema,
  BoardPermissionsResponseSchema,
  BoardResponseSchema,
  BoardViewResponseSchema,
  CreateBoardLabelRequestSchema,
  CreateBoardMilestoneRequestSchema,
  CreateBoardRequestSchema,
  CreateBoardStatusRequestSchema,
  CreateBoardViewRequestSchema,
  CreateTaskRequestSchema,
  CreateSmartTaskRequestSchema,
  CreateSmartTaskResponseSchema,
  ListBoardsResponseSchema,
  ListTasksResponseSchema,
  ListTaskNoticesResponseSchema,
  MyTasksResponseSchema,
  SearchTasksResponseSchema,
  CreateSavedTaskSearchRequestSchema,
  ListSavedTaskSearchesResponseSchema,
  SavedTaskSearchResponseSchema,
  UpdateSavedTaskSearchRequestSchema,
  SetAssigneesRequestSchema,
  SetBoardPermissionsRequestSchema,
  SetBoardPositionRequestSchema,
  SetTaskApproversRequestSchema,
  SetTaskRelationRequestSchema,
  SetTaskSubscriptionRequestSchema,
  SetTaskWatcherRequestSchema,
  TaskActivityPageSchema,
  TaskApprovalRequestSchema,
  TaskFilterSchema,
  TaskStatusSpansResponseSchema,
  TaskResponseSchema,
  TaskMentionAccessResponseSchema,
  TaskKeysResponseSchema,
  UpdateBoardLabelRequestSchema,
  UpdateBoardMilestoneRequestSchema,
  UpdateBoardRequestSchema,
  UpdateBoardStatusRequestSchema,
  UpdateBoardViewRequestSchema,
  UpdateTaskRequestSchema,
  type TaskApprovalDecision,
  type TaskAssigneeInput,
  type TaskFilter,
  type TaskRelationKind,
} from '@calaba/protocol';
import { body, call, callEmpty, qs } from '../lib/api/client';
import type { Completion } from '../lib/boards/completion';

/**
 * Task boards REST (ADR-0042 §3, proto/calaba/v1/boards.proto). The one module that knows the
 * routes and request shapes of the boards contract: the rest of the client imports the entity
 * types from `@calaba/protocol` and calls these. Bodies are protojson through the generated
 * schemas (CLAUDE.md: no hand-written contract types).
 */

/** `?filter=`: the TaskFilter as protojson (one object for server, client, views and bots). */
export function filterParam(f: TaskFilter | undefined): string | undefined {
  if (!f || f.conditions.length === 0) return undefined;
  return JSON.stringify(toJson(TaskFilterSchema, f));
}

export type TaskScope = 'assigned' | 'lead' | 'created' | 'subscribed';

type AssigneeInit = Pick<TaskAssigneeInput, 'userId' | 'isLead' | 'note'>;

export const boardsApi = {
  list: (workspaceId: string, archived = false) =>
    call('GET', `/api/workspaces/${workspaceId}/boards${qs({ archived: archived ? 1 : undefined })}`, ListBoardsResponseSchema),
  /** MANAGE_WORKSPACE; 409 PLAN_LIMIT / BOARD_LIMIT, 409 CONFLICT field key (taken). */
  create: (workspaceId: string, init: MessageInitShape<typeof CreateBoardRequestSchema>) =>
    call('POST', `/api/workspaces/${workspaceId}/boards`, BoardResponseSchema, body(CreateBoardRequestSchema, init)),
  /** With the caller's personal views. */
  get: (boardId: string, signal?: AbortSignal) => call('GET', `/api/boards/${boardId}`, BoardResponseSchema, undefined, signal),
  update: (boardId: string, init: MessageInitShape<typeof UpdateBoardRequestSchema>) =>
    call('PATCH', `/api/boards/${boardId}`, BoardResponseSchema, body(UpdateBoardRequestSchema, init)),
  /** Archive; `purge` deletes for good (MANAGE_BOARD, people only). */
  remove: (boardId: string, purge = false) => callEmpty('DELETE', `/api/boards/${boardId}${qs({ purge: purge ? 1 : undefined })}`),
  /** «Сделать меня владельцем» of a former member's private board: the owner with «Владелец видит приватное». */
  takeOver: (boardId: string) => call('POST', `/api/boards/${boardId}/take-over`, BoardResponseSchema),
  /** Back from the archive (MANAGE_BOARD). */
  restore: (boardId: string) => call('POST', `/api/boards/${boardId}/restore`, BoardResponseSchema),
  /** The caller's own star (CBF-242): PUT stars, DELETE unstars; idempotent, 204. */
  favorite: (boardId: string, on: boolean) => callEmpty(on ? 'PUT' : 'DELETE', `/api/boards/${boardId}/favorite`),
  /** My whole «Избранное» of a workspace (ADR-0180): root items in order, each a board or a folder with its boards; 204. */
  favoriteLayout: (workspaceId: string, items: Array<{ boardId: string } | { folderId: string; boardIds: string[] }>) =>
    callEmpty('PUT', `/api/workspaces/${workspaceId}/boards/favorites`, body(SetBoardFavoritesRequestSchema, { items })),
  /** My folders in «Избранное» (ADR-0180, CBF-265: the only kind): `boardId` — star that board into the new folder. */
  favoriteFolders: {
    create: (workspaceId: string, name: string, boardId = '') =>
      call('POST', `/api/workspaces/${workspaceId}/boards/favorite-folders`, BoardFavoriteFolderResponseSchema, body(CreateBoardFavoriteFolderRequestSchema, { name, boardId })),
    rename: (workspaceId: string, folderId: string, name: string) =>
      call('PATCH', `/api/workspaces/${workspaceId}/boards/favorite-folders/${folderId}`, BoardFavoriteFolderResponseSchema, body(UpdateBoardFavoriteFolderRequestSchema, { name })),
    remove: (workspaceId: string, folderId: string) => callEmpty('DELETE', `/api/workspaces/${workspaceId}/boards/favorite-folders/${folderId}`),
  },
  /** Where I put boards in my own column (ADR-0180): one drop into a category or «Сбросить к общему виду»; 204. */
  placements: (workspaceId: string, init: MessageInitShape<typeof SetBoardPlacementsRequestSchema>) =>
    callEmpty('PUT', `/api/workspaces/${workspaceId}/boards/placements`, body(SetBoardPlacementsRequestSchema, init)),
  /** Hide a board from my sidebar or show it again (ADR-0180); idempotent, 204. */
  hidden: (boardId: string, on: boolean) => callEmpty(on ? 'PUT' : 'DELETE', `/api/boards/${boardId}/hidden`),
  /** My own pin of a board project (ADR-0184): PUT pins, DELETE unpins; idempotent, 204. */
  projectFavorite: (boardId: string, projectId: string, on: boolean) => callEmpty(on ? 'PUT' : 'DELETE', `/api/boards/${boardId}/projects/${projectId}/favorite`),
  /** My whole «Проекты» group of a workspace (ADR-0184 + addendum): root items in order, each a project or a folder with its projects; 204. */
  projectFavoriteLayout: (workspaceId: string, items: Array<{ projectId: string } | { folderId: string; projectIds: string[] }>) =>
    callEmpty('PUT', `/api/workspaces/${workspaceId}/boards/project-favorites`, body(SetBoardProjectFavoritesRequestSchema, { items })),
  /** My folders of the «Проекты» group (ADR-0184 addendum): `projectId` — pin that project into the new folder. */
  projectFolders: {
    create: (workspaceId: string, name: string, projectId = '') =>
      call('POST', `/api/workspaces/${workspaceId}/boards/project-folders`, BoardProjectFolderResponseSchema, body(CreateBoardProjectFolderRequestSchema, { name, projectId })),
    rename: (workspaceId: string, folderId: string, name: string) =>
      call('PATCH', `/api/workspaces/${workspaceId}/boards/project-folders/${folderId}`, BoardProjectFolderResponseSchema, body(UpdateBoardProjectFolderRequestSchema, { name })),
    remove: (workspaceId: string, folderId: string) => callEmpty('DELETE', `/api/workspaces/${workspaceId}/boards/project-folders/${folderId}`),
  },
  /** `categoryId` set: into that category ('' = none) at `position` there (ADR-0058 §1). */
  move: (boardId: string, position: number, categoryId?: string) =>
    call('PUT', `/api/boards/${boardId}/position`, BoardResponseSchema, body(SetBoardPositionRequestSchema, { position, ...(categoryId !== undefined ? { categoryId } : {}) })),
  /** One drag & drop of the boards list (ADR-0058 §1): boards (MANAGE_BOARD each) and categories (CREATE_BOARDS). */
  setOrder: (workspaceId: string, init: MessageInitShape<typeof SetBoardOrderRequestSchema>) =>
    call('PUT', `/api/workspaces/${workspaceId}/boards/order`, SetBoardOrderResponseSchema, body(SetBoardOrderRequestSchema, init)),
  categories: {
    list: (workspaceId: string) => call('GET', `/api/workspaces/${workspaceId}/board-categories`, ListBoardCategoriesResponseSchema),
    /** CREATE_BOARDS; 409 BOARD_CATEGORY_LIMIT over 50. */
    create: (workspaceId: string, init: MessageInitShape<typeof CreateBoardCategoryRequestSchema>) =>
      call('POST', `/api/workspaces/${workspaceId}/board-categories`, BoardCategoryResponseSchema, body(CreateBoardCategoryRequestSchema, init)),
    update: (categoryId: string, init: MessageInitShape<typeof UpdateBoardCategoryRequestSchema>) =>
      call('PATCH', `/api/board-categories/${categoryId}`, BoardCategoryResponseSchema, body(UpdateBoardCategoryRequestSchema, init)),
    /** Its boards move to «без категории» at the end. */
    remove: (categoryId: string) => callEmpty('DELETE', `/api/board-categories/${categoryId}`),
  },
  /** The board webhook (ADR-0058 §4): MANAGE_BOARD + MANAGE_INTEGRATIONS, Business plan. */
  webhook: {
    get: (boardId: string, signal?: AbortSignal) => call('GET', `/api/boards/${boardId}/webhook`, BoardWebhookResponseSchema, undefined, signal),
    /** Creates, replaces or re-enables; `secret` '' = the server generates one (returned once). */
    set: (boardId: string, url: string, secret: string) =>
      call('PUT', `/api/boards/${boardId}/webhook`, BoardWebhookResponseSchema, body(SetBoardWebhookRequestSchema, { url, secret })),
    remove: (boardId: string) => callEmpty('DELETE', `/api/boards/${boardId}/webhook`),
    /** A synchronous «ping» delivery; 429 more often than once per 10 s. */
    ping: (boardId: string) => call('POST', `/api/boards/${boardId}/webhook/ping`, BoardWebhookPingResponseSchema),
  },
  permissions: (boardId: string) => call('GET', `/api/boards/${boardId}/permissions`, BoardPermissionsResponseSchema),
  setPermissions: (boardId: string, init: MessageInitShape<typeof SetBoardPermissionsRequestSchema>) =>
    call('PUT', `/api/boards/${boardId}/permissions`, BoardPermissionsResponseSchema, body(SetBoardPermissionsRequestSchema, init)),

  statuses: {
    create: (boardId: string, init: MessageInitShape<typeof CreateBoardStatusRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/statuses`, BoardResponseSchema, body(CreateBoardStatusRequestSchema, init)),
    update: (boardId: string, statusId: string, init: MessageInitShape<typeof UpdateBoardStatusRequestSchema>) =>
      call('PATCH', `/api/boards/${boardId}/statuses/${statusId}`, BoardResponseSchema, body(UpdateBoardStatusRequestSchema, init)),
    /** The status's tasks move to `moveTo` first; the default status cannot be deleted. */
    remove: (boardId: string, statusId: string, moveTo: string) => callEmpty('DELETE', `/api/boards/${boardId}/statuses/${statusId}${qs({ move_to: moveTo })}`),
  },
  labels: {
    create: (boardId: string, init: MessageInitShape<typeof CreateBoardLabelRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/labels`, BoardResponseSchema, body(CreateBoardLabelRequestSchema, init)),
    update: (boardId: string, labelId: string, init: MessageInitShape<typeof UpdateBoardLabelRequestSchema>) =>
      call('PATCH', `/api/boards/${boardId}/labels/${labelId}`, BoardResponseSchema, body(UpdateBoardLabelRequestSchema, init)),
    remove: (boardId: string, labelId: string) => callEmpty('DELETE', `/api/boards/${boardId}/labels/${labelId}`),
  },
  milestones: {
    create: (boardId: string, init: MessageInitShape<typeof CreateBoardMilestoneRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/milestones`, BoardResponseSchema, body(CreateBoardMilestoneRequestSchema, init)),
    update: (boardId: string, milestoneId: string, init: MessageInitShape<typeof UpdateBoardMilestoneRequestSchema>) =>
      call('PATCH', `/api/boards/${boardId}/milestones/${milestoneId}`, BoardResponseSchema, body(UpdateBoardMilestoneRequestSchema, init)),
    remove: (boardId: string, milestoneId: string) => callEmpty('DELETE', `/api/boards/${boardId}/milestones/${milestoneId}`),
  },
  /**
   * Projects of a board (ADR-0175). `list` (VIEW_BOARD) carries description and progress; the
   * writes (EDIT_TASKS) answer the board, whose `projects` have neither.
   */
  projects: {
    list: (boardId: string, signal?: AbortSignal) => call('GET', `/api/boards/${boardId}/projects`, ListBoardProjectsResponseSchema, undefined, signal),
    /** 409 BOARD_PROJECT_LIMIT (500) / BOARD_PROJECT_EXISTS (the name) / FEATURE_DISABLED. */
    create: (boardId: string, init: MessageInitShape<typeof CreateBoardProjectRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/projects`, BoardResponseSchema, body(CreateBoardProjectRequestSchema, init)),
    /** Unset fields stay; "" clears leadId / startOn / targetOn. */
    update: (boardId: string, projectId: string, init: MessageInitShape<typeof UpdateBoardProjectRequestSchema>) =>
      call('PATCH', `/api/boards/${boardId}/projects/${projectId}`, BoardResponseSchema, body(UpdateBoardProjectRequestSchema, init)),
    /** Its tasks stay without a project. */
    remove: (boardId: string, projectId: string) => call('DELETE', `/api/boards/${boardId}/projects/${projectId}`, BoardResponseSchema),
    /**
     * The project's documents (CBF-293): wiki pages attached to the project, by position. Reading:
     * whoever sees the board; every write needs EDIT_TASKS plus WIKI_VIEW on the named page. Each
     * answer after a change carries the project's whole list, the caller's rows only.
     */
    documents: {
      list: (boardId: string, projectId: string, signal?: AbortSignal) =>
        call('GET', `/api/boards/${boardId}/projects/${projectId}/documents`, ListBoardProjectDocumentsResponseSchema, undefined, signal),
      /** A live page of the board's workspace; a page attached already is a no-op 200. 409 BOARD_PROJECT_DOCUMENT_LIMIT. */
      add: (boardId: string, projectId: string, init: MessageInitShape<typeof AddBoardProjectDocumentRequestSchema>) =>
        call('POST', `/api/boards/${boardId}/projects/${projectId}/documents`, BoardProjectDocumentsResponseSchema, body(AddBoardProjectDocumentRequestSchema, init)),
      /** The listed pages stand in this order, the unmentioned ones follow in their previous order; 204 body → the new list. */
      order: (boardId: string, projectId: string, init: MessageInitShape<typeof SetBoardProjectDocumentsOrderRequestSchema>) =>
        call('PUT', `/api/boards/${boardId}/projects/${projectId}/documents/order`, BoardProjectDocumentsResponseSchema, body(SetBoardProjectDocumentsOrderRequestSchema, init)),
      /** Detaches the page (204); the page itself is untouched; unknown → 404. */
      remove: (boardId: string, projectId: string, pageId: string) => callEmpty('DELETE', `/api/boards/${boardId}/projects/${projectId}/documents/${pageId}`),
    },
  },
  /** Saved task searches of the caller in a workspace (ADR-0139): the left panel's named filters. */
  savedSearches: {
    list: (workspaceId: string) => call('GET', `/api/workspaces/${workspaceId}/task-searches`, ListSavedTaskSearchesResponseSchema),
    /** 409 TASK_SEARCH_LIMIT past 50. */
    create: (workspaceId: string, init: MessageInitShape<typeof CreateSavedTaskSearchRequestSchema>) =>
      call('POST', `/api/workspaces/${workspaceId}/task-searches`, SavedTaskSearchResponseSchema, body(CreateSavedTaskSearchRequestSchema, init)),
    update: (workspaceId: string, id: string, init: MessageInitShape<typeof UpdateSavedTaskSearchRequestSchema>) =>
      call('PATCH', `/api/workspaces/${workspaceId}/task-searches/${id}`, SavedTaskSearchResponseSchema, body(UpdateSavedTaskSearchRequestSchema, init)),
    remove: (workspaceId: string, id: string) => callEmpty('DELETE', `/api/workspaces/${workspaceId}/task-searches/${id}`),
  },
  views: {
    create: (boardId: string, init: MessageInitShape<typeof CreateBoardViewRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/views`, BoardViewResponseSchema, body(CreateBoardViewRequestSchema, init)),
    update: (boardId: string, viewId: string, init: MessageInitShape<typeof UpdateBoardViewRequestSchema>) =>
      call('PATCH', `/api/boards/${boardId}/views/${viewId}`, BoardViewResponseSchema, body(UpdateBoardViewRequestSchema, init)),
    remove: (boardId: string, viewId: string) => callEmpty('DELETE', `/api/boards/${boardId}/views/${viewId}`),
  },

  tasks: {
    /** One page (≤ 500, by status then position); the client loads a board page by page. */
    list: (boardId: string, p: { filter?: TaskFilter; cursor?: string; archived?: boolean; limit?: number } = {}, signal?: AbortSignal) =>
      call(
        'GET',
        `/api/boards/${boardId}/tasks${qs({ filter: filterParam(p.filter), cursor: p.cursor, archived: p.archived ? 1 : undefined, limit: p.limit })}`,
        ListTasksResponseSchema,
        undefined,
        signal,
      ),
    create: (boardId: string, init: MessageInitShape<typeof CreateTaskRequestSchema>) =>
      call('POST', `/api/boards/${boardId}/tasks`, TaskResponseSchema, body(CreateTaskRequestSchema, init)),
    /** With subtasks, related tasks, the parent and the task room. */
    get: (taskId: string, signal?: AbortSignal) => call('GET', `/api/tasks/${taskId}`, TaskResponseSchema, undefined, signal),
    /** `/t/<KEY-N>` deep links (+ the board). */
    byKey: (key: string) => call('GET', `/api/t/${encodeURIComponent(key)}`, TaskResponseSchema),
    update: (taskId: string, init: MessageInitShape<typeof UpdateTaskRequestSchema>) =>
      call('PATCH', `/api/tasks/${taskId}`, TaskResponseSchema, body(UpdateTaskRequestSchema, init)),
    archive: (taskId: string) => call('POST', `/api/tasks/${taskId}/archive`, TaskResponseSchema),
    /** ADR-0175 §7 (MANAGE_BOARD): the task becomes a project of its board, its subtasks move into it, it is archived. */
    convertToProject: (taskId: string, init: MessageInitShape<typeof ConvertTaskToProjectRequestSchema> = {}) =>
      call('POST', `/api/tasks/${taskId}/convert-to-project`, ConvertTaskToProjectResponseSchema, body(ConvertTaskToProjectRequestSchema, init)),
    restore: (taskId: string) => call('POST', `/api/tasks/${taskId}/restore`, TaskResponseSchema),
    /** The full list; exactly one lead when not empty. */
    setAssignees: (taskId: string, assignees: AssigneeInit[]) =>
      call('PUT', `/api/tasks/${taskId}/assignees`, TaskResponseSchema, body(SetAssigneesRequestSchema, { assignees })),
    /** ADR-0049: the full approver list (order kept) and the quorum (0 = all). */
    setApprovers: (taskId: string, userIds: string[], required: number) =>
      call('PUT', `/api/tasks/${taskId}/approvers`, TaskResponseSchema, body(SetTaskApproversRequestSchema, { userIds, required })),
    /**
     * ADR-0049: my own vote; REJECT needs a comment (≤ 500), WITHDRAW clears it. ADR-0108:
     * `onBehalfOf` — a board manager's APPROVE / WITHDRAW for that approver.
     */
    approval: (taskId: string, decision: TaskApprovalDecision, comment = '', onBehalfOf = '') =>
      call('POST', `/api/tasks/${taskId}/approval`, TaskResponseSchema, body(TaskApprovalRequestSchema, { decision, comment, onBehalfOf })),
    setRelation: (taskId: string, relatedId: string, kind: TaskRelationKind) =>
      call('PUT', `/api/tasks/${taskId}/relations`, TaskResponseSchema, body(SetTaskRelationRequestSchema, { relatedId, kind })),
    removeRelation: (taskId: string, relatedId: string, kind: TaskRelationKind) =>
      call('DELETE', `/api/tasks/${taskId}/relations${qs({ related_id: relatedId, kind })}`, TaskResponseSchema),
    /** ADR-0076: make a member a watcher (an editor of the task; 422 guest / bot without the board). */
    addWatcher: (taskId: string, userId: string) =>
      call('PUT', `/api/tasks/${taskId}/watchers`, TaskResponseSchema, body(SetTaskWatcherRequestSchema, { userId })),
    /** ADR-0076: remove a watcher (an editor, or the watcher themselves — «Перестать наблюдать»). */
    removeWatcher: (taskId: string, userId: string) =>
      call('DELETE', `/api/tasks/${taskId}/watchers${qs({ user_id: userId })}`, TaskResponseSchema),
    /** ADR-0076 §5: which of the members see the board / would get only this card if @mentioned (any viewer of the task). */
    mentionAccess: (taskId: string, userIds: string[]) =>
      call('GET', `/api/tasks/${taskId}/mention-access${qs({ user_ids: userIds.join(',') })}`, TaskMentionAccessResponseSchema),
    /** CBF-311, ADR-0194: the task keys of this task's texts I may open (others are absent); ≤ 50. */
    keys: (taskId: string, keys: readonly string[]) =>
      call('GET', `/api/tasks/${taskId}/keys${qs({ keys: keys.join(',') })}`, TaskKeysResponseSchema),
    /** muted false = subscribed with notifications, true = «Отписаться». */
    setSubscription: (taskId: string, muted: boolean) =>
      call('PUT', `/api/tasks/${taskId}/subscription`, TaskResponseSchema, body(SetTaskSubscriptionRequestSchema, { muted })),
    /** Clears Task.unread (the boards badge). */
    markRead: (taskId: string) => callEmpty('PUT', `/api/tasks/${taskId}/read`),
    /** The feed: comments and journal rows, newest first; `before` = the oldest id seen. */
    /** only (ADR-0091 §3): `journal` — journal entries only, `comments` — messages only; a server without it sends both. */
    activity: (taskId: string, p: { before?: string; limit?: number; only?: 'journal' | 'comments' } = {}, signal?: AbortSignal) =>
      call('GET', `/api/tasks/${taskId}/activity${qs({ before: p.before, limit: p.limit, only: p.only })}`, TaskActivityPageSchema, undefined, signal),
    /** The periods in each status, oldest first (to empty = the open one); the «время в статусе» tooltip. */
    statusSpans: (taskId: string, signal?: AbortSignal) => call('GET', `/api/tasks/${taskId}/status-spans`, TaskStatusSpansResponseSchema, undefined, signal),
    /** Live tasks of every board the caller sees, by key and words (the relation picker); `state` — completion (server default all). */
    search: (workspaceId: string, q: string, p: { state?: Completion; limit?: number } = {}, signal?: AbortSignal) =>
      call('GET', `/api/workspaces/${workspaceId}/tasks/search${qs({ q, state: p.state, limit: p.limit })}`, SearchTasksResponseSchema, undefined, signal),
    /** «Недавние» (CBF-179): the latest notice of each task of the workspace, newest first, ≤ 50 tasks. */
    recent: (workspaceId: string, signal?: AbortSignal) =>
      call('GET', `/api/workspaces/${workspaceId}/recent-tasks`, ListTaskNoticesResponseSchema, undefined, signal),
    /**
     * The task search (ADR-0139): text, completion, archive, one board, a filter, a sort and the
     * offset cursor; answers a page, `keyTask` (a typed key, whatever the filters) and snippets.
     */
    find: (
      workspaceId: string,
      p: { q?: string; state?: 'open' | 'done' | 'all'; archived?: '1' | 'only'; boardId?: string; filter?: TaskFilter; sort?: string; cursor?: string; limit?: number },
      signal?: AbortSignal,
    ) =>
      call(
        'GET',
        `/api/workspaces/${workspaceId}/tasks/search${qs({ q: p.q, state: p.state, archived: p.archived, board_id: p.boardId, filter: filterParam(p.filter), sort: p.sort, cursor: p.cursor, limit: p.limit })}`,
        SearchTasksResponseSchema,
        undefined,
        signal,
      ),
    /** Checklists (ADR-0058 §2); every write answers the checklist and the task's counters. */
    checklists: {
      create: (taskId: string, title: string) =>
        call('POST', `/api/tasks/${taskId}/checklists`, TaskChecklistResponseSchema, body(CreateTaskChecklistRequestSchema, { title })),
      update: (checklistId: string, init: MessageInitShape<typeof UpdateTaskChecklistRequestSchema>) =>
        call('PATCH', `/api/checklists/${checklistId}`, TaskChecklistResponseSchema, body(UpdateTaskChecklistRequestSchema, init)),
      /** Answers the counters without a checklist. */
      remove: (checklistId: string) => call('DELETE', `/api/checklists/${checklistId}`, TaskChecklistResponseSchema),
      addItem: (checklistId: string, init: MessageInitShape<typeof CreateTaskChecklistItemRequestSchema>) =>
        call('POST', `/api/checklists/${checklistId}/items`, TaskChecklistResponseSchema, body(CreateTaskChecklistItemRequestSchema, init)),
      /** text / done / position; `checklistId` moves the item to another checklist of the task. */
      updateItem: (itemId: string, init: MessageInitShape<typeof UpdateTaskChecklistItemRequestSchema>) =>
        call('PATCH', `/api/checklist-items/${itemId}`, TaskChecklistResponseSchema, body(UpdateTaskChecklistItemRequestSchema, init)),
      removeItem: (itemId: string) => call('DELETE', `/api/checklist-items/${itemId}`, TaskChecklistResponseSchema),
      /** The item becomes a subtask (SUBTASKS on, the task not a subtask itself). */
      convert: (itemId: string) => call('POST', `/api/checklist-items/${itemId}/convert`, ConvertChecklistItemResponseSchema),
    },
    /** Milestones inside a task (ADR-0063); every write answers the milestone and the task. */
    milestones: {
      create: (taskId: string, init: MessageInitShape<typeof CreateTaskMilestoneRequestSchema>) =>
        call('POST', `/api/tasks/${taskId}/milestones`, TaskMilestoneResponseSchema, body(CreateTaskMilestoneRequestSchema, init)),
      /** name / dueOn ("" clears) / position / completed (a person's toggle: no subtasks linked). */
      update: (milestoneId: string, init: MessageInitShape<typeof UpdateTaskMilestoneRequestSchema>) =>
        call('PATCH', `/api/task-milestones/${milestoneId}`, TaskMilestoneResponseSchema, body(UpdateTaskMilestoneRequestSchema, init)),
      /** Answers the task without the milestone; its subtasks lose the link. */
      remove: (milestoneId: string) => call('DELETE', `/api/task-milestones/${milestoneId}`, TaskMilestoneResponseSchema),
    },
    mine: (workspaceId: string, scope: TaskScope, open = true, signal?: AbortSignal) =>
      call('GET', `/api/me/tasks${qs({ workspace_id: workspaceId, scope, open: open ? 1 : undefined })}`, MyTasksResponseSchema, undefined, signal),
  },

  /** Where description / comment attachments of a board's tasks are uploaded. */
  uploadPath: (boardId: string): string => `/api/boards/${boardId}/files`,
  /** «Создать умную задачу» (CBF-68): files are uploaded to the workspace before a board is known. */
  workspaceUploadPath: (workspaceId: string): string => `/api/workspaces/${workspaceId}/files`,
  /** CBF-68: the model picks the board and shapes the task; 201 with the task, 409 reasons AI_*, NO_BOARDS. */
  createSmart: (workspaceId: string, init: MessageInitShape<typeof CreateSmartTaskRequestSchema>) =>
    call('POST', `/api/workspaces/${workspaceId}/smart-tasks`, CreateSmartTaskResponseSchema, body(CreateSmartTaskRequestSchema, init)),
};
