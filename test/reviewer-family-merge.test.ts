// @ts-nocheck -- the merge fixtures are deliberately loose, like direct-merge and direct-risk-enforcement
// REVIEWER_FAMILY_POLICY on the merge path (#1614): a required policy holds an approved head whose reviewer and worker families are not
// shown to differ, a preferred policy reports it in the merge comment, and off asks nothing.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { API, approvedEvent, goodRoutes, mergerFor, repo } from './helpers/direct.ts';

const HEAD = 'cafe0000cafe';
const known = (family) => ({ origin: 'attempt', family });
const unknown = { origin: 'unknown' };

const lookupOf =
  (pair, seen = []) =>
  async (repository, number, sha) => {
    seen.push([repository, number, sha]);
    return pair;
  };

test('reviewer family off: the merge path never asks for a family and merges an approved head as before', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes());
  let asked = 0;
  merger.familyLookup = async () => {
    asked++;
    return { reviewer: unknown, worker: unknown };
  };
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.equal(asked, 0);
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('reviewer family required: an unknown family holds the approved head, comments once and never merges it', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  assert.equal(await merger.handle(approvedEvent()), 'reviewer_family');
  assert.equal(await merger.handle(approvedEvent()), 'reviewer_family');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'), 'nothing is merged');
  const comments = forgejo.calls.filter((call) => call.method === 'POST' && call.path === API + '/issues/34/comments');
  assert.equal(comments.length, 1, 'the hold is written once per head and reason');
  assert.match(comments[0].body.body, /REVIEWER_FAMILY_POLICY is required/);
  assert.match(comments[0].body.body, /not known/);
});

test('reviewer family required: two different families on the reviewed head let the approved head merge', async () => {
  const seen = [];
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  merger.familyLookup = lookupOf({ reviewer: known('family-a'), worker: known('family-b') }, seen);
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
  assert.deepEqual(seen, [[repo, 34, HEAD]], 'the lookup is for the reviewed head only');
});

test('reviewer family required: the same family for the reviewer and the worker holds the merge', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  merger.familyLookup = lookupOf({ reviewer: known('family-a'), worker: known('family-a') });
  assert.equal(await merger.handle(approvedEvent()), 'reviewer_family');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
  const comment = forgejo.calls.find((call) => call.method === 'POST' && call.path === API + '/issues/34/comments');
  assert.match(comment.body.body, /same model family/);
});

test('reviewer family required: a family read for another head is not a pass for this one', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  merger.familyLookup = async (_repository, _number, sha) =>
    sha === 'f00dfacef00d'
      ? { reviewer: known('family-a'), worker: known('family-b') }
      : { reviewer: unknown, worker: known('family-b') };
  assert.equal(await merger.handle(approvedEvent()), 'reviewer_family');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('reviewer family required: a new merger after a restart holds again and does not keep a pass', async () => {
  const first = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  first.merger.familyLookup = lookupOf({ reviewer: known('family-a'), worker: known('family-b') });
  assert.equal(await first.merger.handle(approvedEvent()), 'merged');

  const second = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  assert.equal(await second.merger.handle(approvedEvent()), 'reviewer_family');
  assert.ok(!second.forgejo.wrote().includes('POST /pulls/34/merge'));
});

test('reviewer family preferred: an unknown family merges and the merge comment says it was only reported', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'preferred' });
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  assert.ok(forgejo.wrote().includes('POST /pulls/34/merge'));
  const comment = forgejo.calls.find((call) => call.method === 'POST' && call.path === API + '/issues/34/comments');
  assert.match(comment.body.body, /merged: approved by the reviewer/);
  assert.match(
    comment.body.body,
    /REVIEWER_FAMILY_POLICY=preferred: the model family of the reviewer or the worker is unknown/,
  );
});

test('reviewer family preferred: a known different pair merges without a family remark', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'preferred' });
  merger.familyLookup = lookupOf({ reviewer: known('family-a'), worker: known('family-b') });
  assert.equal(await merger.handle(approvedEvent()), 'merged');
  const comment = forgejo.calls.find((call) => call.method === 'POST' && call.path === API + '/issues/34/comments');
  assert.doesNotMatch(comment.body.body, /REVIEWER_FAMILY_POLICY/);
});

test('reviewer family required: an unknown family is asked once per look and no retry is scheduled', async () => {
  const { merger, forgejo } = await mergerFor(goodRoutes(), { REVIEWER_FAMILY_POLICY: 'required' });
  let calls = 0;
  merger.familyLookup = async () => {
    calls++;
    return { reviewer: unknown, worker: unknown };
  };
  await merger.handle(approvedEvent());
  assert.equal(calls, 1, 'one look asks once; nothing schedules another');
  assert.ok(!forgejo.wrote().includes('POST /pulls/34/merge'));
});
