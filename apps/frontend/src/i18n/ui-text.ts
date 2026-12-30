// UI messages only. Do not pass account data, chat messages or filenames as keys.
// Placeholders keep their numeric or named identifiers in both languages.
import channels from './messages/channels.js';
import chat from './messages/chat.js';
import common from './messages/common.js';
import docs from './messages/docs.js';
import entry from './messages/entry.js';
import models from './messages/models.js';
import other from './messages/other.js';
import rpa from './messages/rpa.js';
import settings from './messages/settings.js';
import skills from './messages/skills.js';
import studio from './messages/studio.js';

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
