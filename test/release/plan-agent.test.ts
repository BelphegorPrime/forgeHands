import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../../src/config.ts';
import { finalAgentText, RELEASE_PLAN_AGENT_LABEL } from '../../src/release/plan-agent.ts';

const answer = (text: string, source = 'agent', role = 'assistant') => ({
  kind: 'MessageEvent',
  source,
  llm_message: { role, content: [{ type: 'text', text }] },
});

test('release planner only accepts a complete final assistant message without tool activity', () => {
  const valid = 'FORGEHANDS_RELEASE_PLAN_V1\n{"features":[]}';
  assert.equal(finalAgentText({ items: [answer('untrusted', 'user', 'user'), answer(valid)] }), valid);
  assert.equal(finalAgentText({ items: [answer(valid, 'user', 'user')] }), '');
  assert.equal(
    finalAgentText({ items: [answer(valid), answer('unfinished final response')] }),
    'unfinished final response',
  );
  assert.throws(() => finalAgentText({ items: [answer(valid)], next_page_id: 'unread' }), /unbounded/);
  assert.throws(
    () =>
      finalAgentText({
        items: [{ kind: 'ActionEvent', source: 'agent', action: { kind: 'TerminalAction' } }, answer(valid)],
      }),
    /unexpected proposal tool activity/,
  );
});

test('release planner needs an explicit separate OpenHands profile and cannot be selected as an issue label', () => {
  const profile = 'ba316703-e34f-44a7-93bd-59c4c28a55b7';
  const base = {
    FORGE_WEBHOOK_SECRET: 'example-hook-key-0123456789',
    OPENHANDS_API_URL: 'http://openhands:3000',
    OPENHANDS_API_KEY: 'example-session-key',
    FORGE_URL: 'https://forge.example',
    FORGE_TOKEN: 'example-forge-key',
    HUMAN_LOGIN: 'marcel',
    ALLOWED_REPOS: 'owner/test',
    RELEASE_REPOS: JSON.stringify({ 'owner/test': {} }),
    LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile: 'ba316703-e34f-44a7-93bd-59c4c28a55b8' } }),
  };
  assert.equal(loadConfig(base).routes.has(RELEASE_PLAN_AGENT_LABEL), false);
  assert.throws(() => loadConfig({ ...base, FORGEJO_RELEASE_PLAN_PROFILE: profile }), /FORGEJO_RELEASE_PLAN_FROM/);
  const scope = {
    ...base,
    FORGEJO_RELEASE_PLAN_FROM: '2026-01-01T00:00:00Z',
    FORGEJO_RELEASE_PLAN_PROFILE: profile,
  };
  assert.equal(loadConfig(scope).routes.get(RELEASE_PLAN_AGENT_LABEL)?.kind, 'release_plan');
  assert.throws(
    () => loadConfig({ ...scope, LABEL_ROUTES: JSON.stringify({ 'ai:ready': { profile } }) }),
    /must not share/,
  );
  assert.throws(
    () =>
      loadConfig({
        ...scope,
        LABEL_ROUTES: JSON.stringify({ [RELEASE_PLAN_AGENT_LABEL]: { profile } }),
      }),
    /reserved for signed requests/,
  );
});
