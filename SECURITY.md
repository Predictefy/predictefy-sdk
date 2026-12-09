# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in the Predictefy SDKs, CLI, MCP server, or hosted API, please report it responsibly instead of opening a public GitHub issue.

- **Email:** security@predictefy.com (CC support@predictefy.com)
- **Docs & Support:** https://docs.predictefy.com/guides/support/

Please include:

1. Affected package version or API endpoint.
2. Minimal reproduction steps or proof-of-concept request.
3. Expected versus observed behavior and potential impact.

## API Key Handling

- Always pass Predictefy API keys (`pk_live_...`) via the `Authorization: Bearer <key>` header or `PREDICTEFY_API_KEY` environment variable.
- Never embed API keys in query strings, client-side browser bundles, or committed files.
- The MCP server (`@predictefy/mcp`) is read-only + paper-trading by default; live execution tools remain disabled unless `MCP_ENABLE_TRADE=true` is explicitly configured.
