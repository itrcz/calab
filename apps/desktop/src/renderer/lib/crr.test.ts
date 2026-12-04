import { create } from '@bufbuild/protobuf';
import { RecordingPolicyLogEntrySchema, RoomSchema, RoomType } from '@calaba/protocol';
import { timestampFromMs } from '@bufbuild/protobuf/wkt';
import { describe, expect, it } from 'vitest';
import { audioFits, inheritedContinuous, isPermanentVoice, isTempVoice, keepOptions, logLine, recChoiceOf, retentionPatch, AUDIO_KEEP_DAYS, TEXT_KEEP_DAYS } from './crr';

const entry = (kind: string, after: unknown, roomId = '') => create(RecordingPolicyLogEntrySchema, { kind, after: JSON.stringify(after), roomId });

describe('crr (ADR-0181)', () => {
  it('room kinds: mode A on permanent voice rooms, mode B on temporary ones', () => {
    const voice = create(RoomSchema, { type: RoomType.VOICE, workspaceId: 'w' });
    expect(isPermanentVoice(voice)).toBe(true);
    expect(isTempVoice(voice)).toBe(false);
    const temp = create(RoomSchema, { type: RoomType.VOICE, workspaceId: 'w', expiresAt: timestampFromMs(1) });
    expect(isPermanentVoice(temp)).toBe(false);
    expect(isTempVoice(temp)).toBe(true);
    expect(isPermanentVoice(create(RoomSchema, { type: RoomType.TEXT, workspaceId: 'w' }))).toBe(false);
  });

  it('«Как в пространстве»: the default for public rooms, never for private ones (§6.2)', () => {
    expect(inheritedContinuous({ isPrivate: false }, { crrDefaultNewRooms: true })).toBe(true);
    expect(inheritedContinuous({ isPrivate: true }, { crrDefaultNewRooms: true })).toBe(false);
    expect(inheritedContinuous({ isPrivate: false }, { crrDefaultNewRooms: false })).toBe(false);
    expect(recChoiceOf(undefined)).toBe('inherit');
    expect(recChoiceOf(true)).toBe('on');
    expect(recChoiceOf(false)).toBe('off');
  });

  it('retention: audio never longer than text; lowering the text lowers the audio', () => {
    expect(audioFits(30, 365)).toBe(true);
    expect(audioFits(365, 30)).toBe(false);
    expect(audioFits(365, 0)).toBe(true);
    expect(retentionPatch('text', 90, { audio: 30, text: 365 })).toEqual({ crrTextKeepDays: 90 });
    expect(retentionPatch('text', 30, { audio: 90, text: 365 })).toEqual({ crrTextKeepDays: 30, crrAudioKeepDays: 30 });
    expect(retentionPatch('audio', 7, { audio: 30, text: 365 })).toEqual({ crrAudioKeepDays: 7 });
    expect(keepOptions(AUDIO_KEEP_DAYS, 30)).toEqual([...AUDIO_KEEP_DAYS]);
    expect(keepOptions(AUDIO_KEEP_DAYS, 14)).toEqual([7, 14, 30, 90, 180, 365]);
    expect(keepOptions(TEXT_KEEP_DAYS, 60)).toEqual([30, 60, 90, 365, 1095, 0]);
  });

  it('journal lines by kind (workspace.proto RecordingPolicyLogEntry)', () => {
    expect(logLine(entry('workspace_key', { enabled: true })).key).toBe('crr.log.keyOn');
    expect(logLine(entry('default_new_rooms', { enabled: false })).key).toBe('crr.log.defaultOff');
    expect(logLine(entry('retention', { audio_days: 30, text_days: null }))).toEqual({ key: 'crr.log.retention', audio: 30, text: 0 });
    expect(logLine(entry('room', { on: null }, 'r1'))).toEqual({ key: 'crr.log.room', roomId: 'r1', value: 'inherit' });
    expect(logLine(entry('room_meeting_autorecord', { on: true }, 'r1')).value).toBe('on');
    expect(logLine(entry('grant', { role_id: 'x', view_conversations: true }))).toEqual({ key: 'crr.log.roleOn', roleId: 'x' });
    expect(logLine(entry('grant', { user_id: 'u', role_id: 'x', assigned: false }))).toEqual({ key: 'crr.log.memberOff', userId: 'u', roleId: 'x' });
    expect(logLine(entry('grant', { target_type: 'user', target_id: 'u', view_conversations: 'allow' }, 'r1'))).toEqual({ key: 'crr.log.override', roomId: 'r1', userId: 'u', value: 'allow' });
    expect(logLine(entry('grant', { target_type: 'role', target_id: 'x', view_conversations: '' }, 'r1')).roleId).toBe('x');
    expect(logLine(entry('something_new', {})).key).toBe('crr.log.other');
    expect(logLine(create(RecordingPolicyLogEntrySchema, { kind: 'workspace_key', after: 'not json' })).key).toBe('crr.log.keyOff');
  });
});
