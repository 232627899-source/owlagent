import test from 'node:test';
import assert from 'node:assert/strict';
import { searchSettings, settingsPages, settingsNavigation } from '../src/utils/settingsNav';

test('设置分类按角色过滤，普通账号不能从关键词发现管理员专用项', () => {
  assert.deepEqual(searchSettings('  ', true).map(p => p.id), settingsPages.map(p => p.id));
  assert.deepEqual(searchSettings('', false).map(p => p.id), ['display', 'voice', 'keys', 'system']);
  for (const query of ['代理', '口令', '网络连接', 'VPN', '数据与备份', '开机自启', '检查更新', '令牌']) {
    assert.deepEqual(searchSettings(query, false), [], query);
    assert.ok(searchSettings(query, true).length > 0, query);
  }
});

test('设置搜索支持大小写、多个词、同义词与页内定位', () => {
  for (const [query, page, anchor] of [
    [' Ctrl+j ', 'keys', 'keys'], ['  字体  大小 ', 'display', 'size'], ['动效', 'display', 'motion'],
    ['自动 备份', 'backup', 'schedule'], ['系统 更新', 'system', 'update'], ['麦克风', 'voice', 'mic'],
    ['仅留最新一份', 'backup', 'single'], ['每天备份', 'backup', 'schedule'], ['备份时间', 'backup', 'time'],
    ['备份分钟', 'backup', 'minute'],
    ['立即备份', 'backup', 'run'], ['备份提醒', 'backup', 'reminder'], ['备份文件', 'backup', 'files'],
    ['设置口令', 'backup', 'password'], ['备份目录', 'backup', 'directory'],
    ['vpn 节点', 'network', 'vpn'], ['数据目录', 'system', 'about'],
  ]) {
    assert.deepEqual(searchSettings(query, true).map(item => [item.id, item.anchor]), [[page, anchor]], query);
  }
  assert.ok(searchSettings('自动', true).length >= 3);
  assert.deepEqual(searchSettings('没有这个选项', true), []);
});

test('恢复、代理地址及令牌定位到独立控件，普通账号不显示管理员设置', () => {
  for (const [term, anchor] of [['一键恢复','restore'], ['恢复','restore'], ['代理地址','proxy'], ['更新源令牌','token'], ['token','token']]) {
    assert.equal(searchSettings(term, true)[0]?.anchor, anchor);
    assert.equal(searchSettings(term, false).length, 0);
  }
});

test('工作台操作优先于快捷键说明，分类搜索保留正常顺序和权限', () => {
  const commands = [
    { key: 'users', group: 'accounts', label: '用户管理' },
    { key: 'act:account', group: 'accounts', label: '我的账号' },
    { key: 'act:workbench', group: 'search', label: '展开或收起对话工作台' },
  ];
  const first = (q: string, allowed = commands) => settingsNavigation(q, allowed, true, false, [])[0].items[0];
  assert.equal(first('工作台').actions[0]?.key, 'act:workbench');
  assert.equal(first('Ctrl+J').id, 'keys');
  assert.equal(first('账号与权限').id, 'accounts');
  assert.deepEqual(first('账号 与 权限').actions.map(a => a.key), ['act:account', 'users']);
  assert.deepEqual(first('账号与权限', commands.slice(1)).actions.map(a => a.key), ['act:account']);
});

test('英文、拼音和混合检索定位到原控件，管理员专用词条不可越权', () => {
  const expected = [
    ['  DARK   mode ', 'theme'], ['waiguan', 'theme'], ['language', 'language'], ['語言', 'language'],
    ['简体中文', 'language'], ['英文', 'language'], ['yuyan', 'language'], ['English', 'language'],
    ['reduce motion', 'motion'], ['zihao 16', 'size'], ['font 大小', 'size'], ['compact', 'density'],
    ['read aloud', 'speech'], ['voice input', 'mic'], ['Keyboard shortcuts', 'keys'],
  ];
  for (const [term, anchor] of expected) assert.equal(searchSettings(term, false)[0]?.anchor, anchor, term);
  for (const [term, anchor] of [
    ['network proxy', 'proxy'], ['VPN QR', 'vpn'], ['data and backups', 'backup'],
    ['backup directory', 'directory'], ['backup passphrase', 'password'], ['restore', 'restore'],
    ['startup', 'startup'], ['system update', 'update'], ['UPdate Token', 'token'],
  ]) {
    assert.deepEqual(searchSettings(term, false), [], term);
    assert.equal(searchSettings(term, true)[0]?.anchor, anchor, term);
  }
});

test('完整英文分类名与中文索引共用顺序，回车进入分类时不执行同名操作', () => {
  const user = { key: 'users', group: 'accounts', label: 'Accounts and permissions' };
  const account = { key: 'act:account', group: 'accounts', label: 'My account' };
  for (const term of ['账号 与 权限', 'ACCOUNTS & permissions', ' Accounts  and Permissions ']) {
    const item = settingsNavigation(term, [user, account], true, true, [])[0].items[0];
    assert.equal(item.id, 'accounts', term);
    assert.deepEqual(item.actions, [account, user], term);
    assert.equal(item.actions[0], account);
    assert.deepEqual(settingsNavigation(term, [], false, false, [])[0].items, []);
  }
});

test('繁体设置支持分类及功能名检索，权限限制与简体一致', () => {
  for (const [query, anchor] of [
    ['夜間模式', 'theme'], ['減少動態效果', 'motion'], ['字型大小', 'size'],
    ['閱讀字級', 'size'], ['語言', 'language'], ['語音辨識', 'mic'], ['訊息間距', 'density'],
    ['鍵盤快速鍵', 'keys'], ['快速鍵', 'keys'], ['伺服器', 'access'],
  ]) assert.equal(searchSettings(query, false)[0]?.anchor, anchor, query);
  for (const query of ['開機啟動', '網路連線', '檢查更新', '資料與備份', '備份路徑', '更新來源', '金鑰']) {
    assert.deepEqual(searchSettings(query, false), [], query);
    assert.ok(searchSettings(query, true).length > 0, query);
  }
  const command = { key: 'models', label: '模型設定', group: 'assistant' };
  const result = settingsNavigation('模型與助手', [command], false, false, []);
  assert.equal(result[0]?.items[0]?.id, 'assistant');
  assert.deepEqual(result[0]?.items[0]?.actions, [command]);
  assert.deepEqual(settingsNavigation('模型與助手', [], false, false, []).flatMap(g => g.items), []);
});
