import 'reflect-metadata';

import { container, instanceCachingFactory } from 'tsyringe';
import { createDecisionClient, type DecisionClient, type DecisionClientConfig } from '../decision-client.ts';

const decisionClient = Symbol('ai.decision-client');

export interface AiServices {
  readonly decisions: DecisionClient;
}

/** Compose an isolated AI scope. Importing or composing it does not contact a provider. */
export function createAiServices(config: DecisionClientConfig, request: typeof fetch = fetch): AiServices {
  const scope = container.createChildContainer();
  const decisionConfig = { ...config };
  scope.register<DecisionClient>(decisionClient, {
    useFactory: instanceCachingFactory(() => createDecisionClient(decisionConfig, request)),
  });
  return Object.freeze({ decisions: scope.resolve<DecisionClient>(decisionClient) });
}
