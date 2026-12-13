import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  e2eSuiteMarker,
  htmlCommentCarry,
  isOperatorQuestionLine,
  OPERATOR_QUESTION_MARKER,
  plannedReleaseMarker,
  planReviewMarker,
  releasePlanMarker,
  reviewEscalationMarker,
} from '../src/utils/markers.ts';

const digest = 'a'.repeat(64);
const head = 'b'.repeat(40);
const nonce = '123e4567-e89b-12d3-a456-426614174000';

test('markers keep the exact strings that older versions stored in forge comments', () => {
  assert.equal(reviewEscalationMarker.format('abc'), '<!-- forgehands:review-escalation:abc -->');
  assert.equal(releasePlanMarker.format(digest), '<!-- forgehands-release-plan:v1:' + digest + ' -->');
  assert.equal(
    planReviewMarker.format(digest, head, nonce),
    '<!-- forgehands-release-plan-review:v1:' + digest + ':' + head + ':' + nonce + ' -->',
  );
  assert.equal(plannedReleaseMarker.format(digest), '<!-- forgehands-planned-release:v1:' + digest + ' -->');
  assert.equal(e2eSuiteMarker.format('run-1'), '<!-- forgehands-e2e:run-1 -->');
  assert.equal(OPERATOR_QUESTION_MARKER, 'Operator question:');
});

test('markers read back what they format, and stored legacy lines still parse', () => {
  assert.deepEqual(reviewEscalationMarker.read('<!-- forgehands:review-escalation:abc -->'), ['abc']);
  assert.deepEqual(releasePlanMarker.read(releasePlanMarker.format(digest)), [digest]);
  assert.deepEqual(
    planReviewMarker.read('<!-- forgehands-release-plan-review:v1:' + digest + ':' + head + ':' + nonce + ' -->'),
    [digest, head, nonce],
  );
  assert.deepEqual(plannedReleaseMarker.read('<!-- forgehands-planned-release:v1:' + digest + ' -->'), [digest]);
  assert.deepEqual(e2eSuiteMarker.read('<!-- forgehands-e2e:7f3c -->'), ['7f3c']);
});

test('a marker reader rejects other kinds, other text and the wrong number of fields', () => {
  assert.equal(releasePlanMarker.read(plannedReleaseMarker.format(digest)), null);
  assert.equal(e2eSuiteMarker.read('<!-- forgehands-e2e: -->'), null);
  assert.equal(e2eSuiteMarker.read(' <!-- forgehands-e2e:x -->'), null);
  assert.equal(e2eSuiteMarker.read('text <!-- forgehands-e2e:x -->'), null);
  assert.equal(planReviewMarker.read('<!-- forgehands-release-plan-review:v1:' + digest + ' -->'), null);
  assert.throws(() => planReviewMarker.format(digest));
});

test('the operator question marker is only an exact standalone line', () => {
  assert.equal(isOperatorQuestionLine('Operator question:'), true);
  assert.equal(isOperatorQuestionLine('Operator question: why'), false);
  assert.equal(isOperatorQuestionLine(' Operator question:'), false);
  assert.equal(isOperatorQuestionLine('Operator question:  '), false);
});

test('htmlCommentCarry follows an HTML comment across lines and ignores lines outside one', () => {
  assert.equal(htmlCommentCarry('Version: 1.0.0', false), null);
  assert.equal(htmlCommentCarry('<!-- start', false), true);
  assert.equal(htmlCommentCarry('Version: 9', true), true);
  assert.equal(htmlCommentCarry('end -->', true), false);
  assert.equal(htmlCommentCarry('<!-- one --> text', false), false);
  assert.equal(htmlCommentCarry('--> <!-- again', true), true);
});
