import assert from 'node:assert/strict';
import { test } from 'node:test';
import { botKey, issueOfKey, prKey, repositoryOfKey, ticketKey } from '../src/utils/keys.ts';

test('ticket, pull request and bot keys lower-case the repository, so a lookup never misses on spelling', () => {
  assert.equal(ticketKey('Owner/Hello', 7), 'owner/hello#7');
  assert.equal(prKey('Owner/Hello', 7), 'owner/hello#pr7');
  assert.equal(botKey('Owner/Hello', 7), 'owner/hello!pr7');
});

test('a key is read back to its repository and issue number in all three forms', () => {
  assert.equal(repositoryOfKey('owner/hello#7'), 'owner/hello');
  assert.equal(repositoryOfKey('owner/hello#pr7'), 'owner/hello');
  assert.equal(repositoryOfKey('owner/hello!pr7:ai:ready'), 'owner/hello');
  assert.equal(issueOfKey('owner/hello#7'), 7);
  assert.equal(issueOfKey('owner/hello!pr7'), 0);
});
