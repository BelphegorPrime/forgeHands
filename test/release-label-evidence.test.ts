// @ts-nocheck -- hand-written webhook fixtures are deliberately loose; src/ is checked strictly.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeEvent } from '../src/webhook/events.ts';
import { normalizeGitlabEvent } from '../src/forge/gitlab/webhook.ts';

const allowed = new Set(['owner/hello']);
const label = 'ai:ready';
const forgePayload = (action, extra = {}) => ({
  action,
  issue: {
    number: 26,
    title: 'T',
    body: 'B',
    html_url: 'https://forgejo.example/owner/hello/issues/26',
    labels: [{ id: 1, name: label }],
  },
  repository: {
    full_name: 'owner/hello',
    clone_url: 'https://forgejo.example/owner/hello.git',
    html_url: 'https://forgejo.example/owner/hello',
    default_branch: 'main',
  },
  sender: { login: 'marcel' },
  ...extra,
});
const gitlabPayload = (action, current, previous, extra = {}) => ({
  object_kind: 'issue',
  event_type: 'issue',
  user: { username: 'marcel' },
  project: {
    id: 7,
    path_with_namespace: 'owner/hello',
    web_url: 'https://gitlab.example/owner/hello',
    git_http_url: 'https://gitlab.example/owner/hello.git',
    default_branch: 'main',
  },
  object_attributes: {
    id: 1,
    iid: 26,
    title: 'T',
    description: 'B',
    state: 'opened',
    action,
    type: 'Issue',
    url: 'https://gitlab.example/owner/hello/-/issues/26',
  },
  labels: current.map((title) => ({ title })),
  changes: {
    labels: {
      previous: previous.map((title) => ({ title })),
      current: current.map((title) => ({ title })),
    },
  },
  ...extra,
});

test('Forgejo labeled with an explicit matching label sets native label evidence', () => {
  const event = normalizeEvent('issues', forgePayload('labeled', { label: { id: 1, name: label } }), allowed, [label]);
  assert.equal(event?.native_label_added, label);
});

test('Forgejo label_updated does not set native label evidence when labelEvents is on', () => {
  const event = normalizeEvent(
    'issues',
    forgePayload('label_updated', { label: { id: 1, name: label } }),
    allowed,
    [label],
    { labelEvents: true },
  );
  assert.equal(event?.label_event, true);
  assert.equal(event?.native_label_added, undefined);
});

test('Forgejo opened with a label does not set native label evidence', () => {
  const event = normalizeEvent('issues', forgePayload('opened'), allowed, [label]);
  assert.equal(event?.native_label_added, undefined);
});

test('Forgejo labeled with a different payload label does not set native label evidence', () => {
  const event = normalizeEvent('issues', forgePayload('labeled', { label: { id: 2, name: 'bug' } }), allowed, [label]);
  assert.equal(event, null);
});

test('Forgejo labeled without a payload label does not set native label evidence', () => {
  const event = normalizeEvent('issues', forgePayload('labeled'), allowed, [label]);
  assert.equal(event, null);
});

for (const labelEvents of [false, true]) {
  const mode = labelEvents ? 'with' : 'without';
  const options = { labelEvents };

  test(`GitLab update from previous-absent to current-present sets native label evidence ${mode} labelEvents`, () => {
    const event = normalizeGitlabEvent(
      'Issue Hook',
      gitlabPayload('update', [label], []),
      allowed,
      [label],
      options,
    );
    assert.equal(event?.native_label_added, label);
    if (labelEvents) assert.equal(event?.label_event, true);
    else assert.equal(event?.label_event, undefined);
  });

  test(`GitLab update with label present in both does not set native label evidence ${mode} labelEvents`, () => {
    const event = normalizeGitlabEvent(
      'Issue Hook',
      gitlabPayload('update', [label, 'bug'], [label]),
      allowed,
      [label],
      options,
    );
    if (labelEvents) {
      assert.equal(event?.label, label);
      assert.equal(event?.native_label_added, undefined);
    } else {
      assert.equal(event, null);
    }
  });

  test(`GitLab open does not set native label evidence ${mode} labelEvents`, () => {
    const event = normalizeGitlabEvent('Issue Hook', gitlabPayload('open', [label], []), allowed, [label], options);
    assert.equal(event?.label, label);
    assert.equal(event?.native_label_added, undefined);
  });

  test(`GitLab removal returns no event or no mark ${mode} labelEvents`, () => {
    const event = normalizeGitlabEvent(
      'Issue Hook',
      gitlabPayload('update', ['bug'], [label]),
      allowed,
      [label],
      options,
    );
    assert.equal(event?.native_label_added, undefined);
  });

  test(`GitLab update that does not touch labels returns no event or no mark ${mode} labelEvents`, () => {
    const payload = gitlabPayload('update', [label], [label]);
    delete payload.changes;
    const event = normalizeGitlabEvent('Issue Hook', payload, allowed, [label], options);
    assert.equal(event, null);
  });

  test(`GitLab update with two additions does not set native label evidence ${mode} labelEvents`, () => {
    const event = normalizeGitlabEvent(
      'Issue Hook',
      gitlabPayload('update', [label, 'bug'], []),
      allowed,
      [label],
      options,
    );
    assert.equal(event?.native_label_added, undefined);
  });

  test(`GitLab update with missing previous does not set native label evidence ${mode} labelEvents`, () => {
    const payload = gitlabPayload('update', [label], []);
    delete payload.changes.labels.previous;
    const event = normalizeGitlabEvent('Issue Hook', payload, allowed, [label], options);
    assert.equal(event?.native_label_added, undefined);
  });
  for (const [description, invalidPrevious] of [
    ['null', null],
    ['non-array', {}],
    ['invalid entry', [null]],
  ] as const) {
    test(`GitLab update with ${description} in previous does not set native label evidence ${mode} labelEvents`, () => {
      const payload = gitlabPayload('update', [label], []);
      const malformed = { ...payload, changes: { labels: { ...payload.changes.labels, previous: invalidPrevious } } };
      const event = normalizeGitlabEvent('Issue Hook', malformed, allowed, [label], options);
      assert.equal(event?.label, label);
      assert.equal(event?.native_label_added, undefined);
    });
  }
  test(`GitLab update with invalid current entry does not set native label evidence ${mode} labelEvents`, () => {
    const payload = gitlabPayload('update', [label], []);
    const malformed = {
      ...payload,
      changes: { labels: { ...payload.changes.labels, current: [...payload.changes.labels.current, null] } },
    };
    const event = normalizeGitlabEvent('Issue Hook', malformed, allowed, [label], options);
    assert.equal(event?.label, label);
    assert.equal(event?.native_label_added, undefined);
  });
}
