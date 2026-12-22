# Embedding provider configuration

Agent-Memory supports web configuration for an embedding provider.

OpenAI is the first provider.

The configuration is disabled until an administrator saves a valid HTTPS endpoint, API key, model and positive vector dimension.

Saving a configuration sends one probe request before enabling it.

The API key is never returned by the API or displayed by the Panel.

A runtime HTTP 401 or 403 disables the configuration version that made the request.

The provider is reserved for finding similar tasks. No runtime feature uses it yet: a save, or turning it on, sends only the probe.

Conversations and memories are never sent to this provider. Memory search uses the `memory.embedding` section of the Core configuration file.
