# Decision connectors (not wired into ForgeHands)

The dependency-free `DecisionClient` covers the shared text subset of [System One](https://docs.system-one.dev/en/docs/api) and [OpenAI Decisions](https://developers.openai.com/api/docs/guides/decisions): boolean probabilities, categorical choices, and an ordered scoring rubric. This is the native OpenAI Decisions endpoint, not structured generation through Responses. Configure the protocol, full endpoint (for example `https://api.openai.com/v1/decisions` or `https://system-one.dev/v1/systemone`), and model explicitly. Supply a credential only through trusted application configuration. There is no automatic provider fallback, network request at initialization, or ForgeHands environment option in this patch.

## Future ForgeHands composition

Expose one typed `AiServices` instance per application bootstrap, injected into consumers, not a process-wide singleton. It can expose separate decision and language-model capabilities later; do not make generation implement the decision interface. Keep account settings, credentials and model selection at that composition boundary. Validate evidence independently of confidence, minimize what is sent, and do not send private tickets to public services without authorization.

For the catalog, a provider-backed classification would be an advisory input, not a label, closure or worker trigger. Full catalog integration, OpenHands profiles, deployment and real requests are out of scope here.

### AI service composition

`createAiServices` creates a TSyringe child container per AI scope and exposes the typed Decision client. Register dependencies explicitly with factories at this boundary. Do not pass the container to feature code or register services globally. Configuration still selects the wire protocol. Future LLM capabilities can be added as separate typed services instead of expanding the Decision interface.

The ForgeHands entry point loads `reflect-metadata` in the composition root (`src/runtime/services.ts`) before TSyringe is used. Decorators and metadata emission are allowed since the build step was approved (see [docs/adr/dependency-injection-autowiring.md](adr/dependency-injection-autowiring.md)); only the composition root creates or resolves from the container. ForgeHands still does not import the composition module, read new environment variables, or make provider calls by default.
