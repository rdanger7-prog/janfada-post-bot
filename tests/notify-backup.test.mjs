import { test } from 'node:test';
import assert from 'node:assert/strict';
import { notifyFailureHint, COMMANDS, COMMANDS_VERSION } from '../worker.js';

const env = { BOT_USERNAME: 'Janfadapostxxxbot', NOTIFY_CHAT_ID: '-1005796204134' };

test('notify hint: chat not found means bot is not a channel member, remedy is admin + /notifytest', () => {
  const hint = notifyFailureHint(env, new Error('Telegram sendDocument: Bad Request: chat not found'));
  assert.match(hint, /عضو کانال اعلان نیست/);
  assert.match(hint, /@Janfadapostxxxbot رو ادمین کن/);
  assert.match(hint, /\/notifytest/);
});

test('notify hint: rights error means enable post-messages permission', () => {
  const hint = notifyFailureHint(env, new Error('Telegram sendMessage: Bad Request: not enough rights to send text messages to the chat'));
  assert.match(hint, /اجازه‌ی ارسال پیام نداره/);
  assert.match(hint, /\/notifytest/);
});

test('notifytest is in the command menu with a bumped version', () => {
  assert.ok(COMMANDS.some((c) => c.command === 'notifytest'));
  assert.equal(COMMANDS_VERSION, 'v10-notifytest');
});
