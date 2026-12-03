import { test } from 'node:test';
import assert from 'node:assert/strict';
import { C2S, S2C, validateC2S } from '../shared/protocol.js';
import { withPlatformProtocol } from '../shared/integrations/platformProtocol.js';

test('upstream room options and platform extensions validate together without relaxing field checks', () => {
  const create = { t: 'room.create', mode: 'coop', public: true, plugins: [] };
  assert.equal(validateC2S(create), null);
  for (const change of [{ public: 'true' }, { plugins: 'all' }, { mode: 'other' }]) {
    assert.match(validateC2S({ ...create, ...change }), /^bad field /);
  }
  const hello = { t: 'hello', name: 'Doctor', delta: 1, guest: false, bakaboxLoggedIn: true, accountId: 'account_1' };
  assert.equal(validateC2S(hello), null);
  for (const change of [{ delta: '1' }, { guest: 0 }, { bakaboxLoggedIn: 'true' }, { accountId: '../account' }]) {
    assert.match(validateC2S({ ...hello, ...change }), /^bad field /);
  }
  for (const type of ['room.join', 'room.spectate']) {
    assert.equal(validateC2S({ t: type, code: 'ABCD', testAck: true, source: 'directory', roomInstanceId: 'rm_1234' }), null);
    assert.equal(validateC2S({ t: type, code: 'ABCD', source: 'anywhere' }), 'bad field source');
    assert.equal(validateC2S({ t: type, code: 'ABCD', testAck: false }), 'bad field testAck');
  }
  assert.equal(validateC2S({ t: 'ping', c: 1, futureField: true }), null, 'retain upstream unknown-field compatibility');
  assert.equal(validateC2S({ t: 'unregistered' }), 'unknown type unregistered');
  assert.equal(new Set(S2C).size, S2C.length);
});

test('platform composition preserves upstream validators, required fields and optional lists without mutation', () => {
  const required = (value) => value === 'required';
  const boolean = (value) => typeof value === 'boolean';
  const base = Object.fromEntries(['hello', 'room.create', 'room.join', 'room.spectate'].map((type) => [type,
    Object.freeze({ upstream: required, optional: boolean, $optional: Object.freeze(['optional']) }),
  ]));
  Object.freeze(base);
  const validators = { isInt: Number.isInteger, isStr: (v) => typeof v === 'string', isBool: boolean, isId: (v) => typeof v === 'string', isVersionId: (v) => typeof v === 'string' };
  const composed = withPlatformProtocol(base, validators);
  for (const type of Object.keys(base)) {
    assert.equal(composed[type].upstream, required);
    assert.equal(composed[type].optional, boolean);
    assert.equal(composed[type].$optional.includes('upstream'), false);
    assert.equal(composed[type].$optional.includes('optional'), true);
    assert.notEqual(composed[type].$optional, base[type].$optional);
  }
  assert.ok(composed['room.create'].$optional.includes('public'));
  assert.equal(base['room.create'].public, undefined);
  assert.throws(() => withPlatformProtocol({ ...base, 'room.create': { public: boolean } }, validators), /overlaps upstream room.create.public/);
  assert.throws(() => withPlatformProtocol({ ...base, 'room.list': {} }, validators), /overlaps upstream room.list/);
  assert.equal(C2S['room.create'].public(true), true);
});
