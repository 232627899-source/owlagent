import { apiGet, apiPost, apiPut, apiDelete } from './client';

/**
 * 工作组（05 篇模块 10 / 权限 group_chat）：把多个 AI 角色 + 人类成员放进同一个房间协作。
 * v1 管理层——房间 / 成员 / 上下文压缩配置；多 AI 实时协作回复待引擎接入（前端如实标注）。
 */
export interface AiMember {
  profileId: string;
  name: string;
  description?: string;
}
export interface HumanMember {
  name: string;
}
export interface CompressConfig {
  enabled: boolean;
  triggerTokens: number;
  maxHistoryTokens: number;
  keepRecent: number;
}
export interface GroupRoom {
  id: string;
  name: string;
  inviteCode: string;
  aiMembers: AiMember[];
  humanMembers: HumanMember[];
  compress: CompressConfig;
  createdAt: number;
  updatedAt: number;
}
export interface RoomList {
  rooms: GroupRoom[];
}
type RoomResult = { ok: boolean; room: GroupRoom } & RoomList;

export function listRooms() {
  return apiGet<RoomList>('/api/groupchat');
}
export function createRoom(name: string) {
  return apiPost<RoomResult>('/api/groupchat', { name });
}
export function renameRoom(id: string, name: string) {
  return apiPut<RoomResult>(`/api/groupchat/${encodeURIComponent(id)}`, { name });
}
export function removeRoom(id: string) {
  return apiDelete<{ ok: boolean } & RoomList>(`/api/groupchat/${encodeURIComponent(id)}`);
}
export function addAiMember(id: string, m: { profileId: string; name: string; description?: string }) {
  return apiPost<RoomResult>(`/api/groupchat/${encodeURIComponent(id)}/ai-members`, m);
}
export function removeAiMember(id: string, profileId: string) {
  return apiDelete<RoomResult>(
    `/api/groupchat/${encodeURIComponent(id)}/ai-members/${encodeURIComponent(profileId)}`,
  );
}
export function addHumanMember(id: string, name: string) {
  return apiPost<RoomResult>(`/api/groupchat/${encodeURIComponent(id)}/human-members`, { name });
}
export function removeHumanMember(id: string, name: string) {
  return apiDelete<RoomResult>(
    `/api/groupchat/${encodeURIComponent(id)}/human-members?name=${encodeURIComponent(name)}`,
  );
}
export function setCompress(id: string, patch: Partial<CompressConfig>) {
  return apiPut<RoomResult>(`/api/groupchat/${encodeURIComponent(id)}/compress`, patch);
}
/** 手动强制压缩：后端真跑引擎，把早前讨论凝练成摘要返回（不改存储）。summary 为纪要正文。 */
export function forceCompress(id: string) {
  return apiPost<{ ok: boolean; note?: string; summary?: string; olderCount?: number; keptRecent?: number }>(
    `/api/groupchat/${encodeURIComponent(id)}/compress/force`,
    {},
  );
}
export function regenerateInviteCode(id: string) {
  return apiPost<RoomResult>(`/api/groupchat/${encodeURIComponent(id)}/invite-code/regenerate`, {});
}

/** 一条群聊消息（人类成员 / AI 角色发的）。 */
export interface GroupSender {
  kind: 'human' | 'ai';
  name: string;
  profileId?: string;
}
/** AI 成员回复里交出来的产物（2026-09-18）：房主媒体库里的同源地址——图片直接显示，其余出下载卡。 */
export interface GroupAttachment {
  kind: 'file' | 'image';
  url: string;
  /** 下载卡上的文件名（已带扩展名）。 */
  name?: string;
  mime?: string;
}
export interface GroupMessage {
  id: string;
  sender: GroupSender;
  text: string;
  ts: number;
  /** 这条回复交出来的文档 / 图片（没有＝不带这个字段）。 */
  attachments?: GroupAttachment[];
}
/** 取房间群聊记录（前端群聊视图 + 实时刷新轮询用）。 */
export function getGroupMessages(id: string) {
  return apiGet<{ messages: GroupMessage[] }>(`/api/groupchat/${encodeURIComponent(id)}/messages`);
}
/** 发一条消息 → 后台触发房内各 AI 成员轮流回复（前端靠轮询看回复陆续出现）。 */
export function postGroupMessage(id: string, text: string, fromName?: string) {
  return apiPost<{ ok: boolean; human?: GroupMessage; note?: string; error?: string }>(
    `/api/groupchat/${encodeURIComponent(id)}/messages`,
    { text, fromName },
  );
}
/** 删除某房一条群聊记录（右键单删）。 */
export function deleteGroupMessage(id: string, msgId: string) {
  return apiDelete<{ ok: boolean }>(
    `/api/groupchat/${encodeURIComponent(id)}/messages/${encodeURIComponent(msgId)}`,
  );
}
/** 清空某房群聊记录。 */
export function clearGroupMessages(id: string) {
  return apiDelete<{ ok: boolean }>(`/api/groupchat/${encodeURIComponent(id)}/messages`);
}
