# Embedding provider configuration

Agent-Memory supports web configuration for an embedding provider.

OpenAI is the first provider.

The configuration is disabled until an administrator saves a valid HTTPS endpoint, API key, model and positive vector dimension.

Saving a configuration sends one probe request before enabling it.

The API key is never returned by the API or displayed by the Panel.

A runtime HTTP 401 or 403 disables the configuration version that made the request.

Skill candidate input accepts only tasks with at least 10 model calls.
