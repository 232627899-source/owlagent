// 繁體中文（台灣）介面文案。僅翻譯固定詞條，保留變數與實際檔名。
import channels from './messages-tw/channels.js';
import chat from './messages-tw/chat.js';
import common from './messages-tw/common.js';
import docs from './messages-tw/docs.js';
import entry from './messages-tw/entry.js';
import models from './messages-tw/models.js';
import other from './messages-tw/other.js';
import rpa from './messages-tw/rpa.js';
import settings from './messages-tw/settings.js';
import skills from './messages-tw/skills.js';
import studio from './messages-tw/studio.js';

const messages: Readonly<Record<string, string>> = {
  ...channels,
  ...chat,
  ...common,
  ...docs,
  ...entry,
  ...models,
  ...other,
  ...rpa,
  ...settings,
  ...skills,
  ...studio,
};

export default messages;
