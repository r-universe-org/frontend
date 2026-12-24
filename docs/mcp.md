# R-universe MCP server

An MCP client can search current R packages, then use the returned package name and owning universe to read metadata, dependencies and documentation. For example, ask “Find packages for mixed-effects models, read the help for a fitting function, and cite its manual.” R-universe supplies the search ranking. Runtime comparisons require benchmarks for the relevant workload.

## Connect a client

The local Streamable HTTP endpoint is `http://127.0.0.1:3000/_global/mcp`. It supports modern discovery (`2026-07-28`) and legacy initialization (`2025-11-25`) with the official SDK. Each request can reach any frontend worker. The intended hosted URL, once deployed and verified, is `https://r-universe.dev/mcp`. [Protocol documentation](https://modelcontextprotocol.io/specification/2026-07-28)

For stdio, run `npm install` in the checkout, then launch `node /absolute/path/to/frontend/bin/mcp-stdio.js` from your client. The command reads the updated frontend’s public REST API and sends diagnostics to stderr. To use a locally running frontend before deployment, set `R_UNIVERSE_MCP_BASE=http://127.0.0.1:3000` in the **stdio process environment**. This override accepts a loopback HTTP origin. The frontend provides the MongoDB connection. Both transports use public data and require no API key.

| Client | Local setup |
|---|---|
| Codex | `codex mcp add r-universe --url http://127.0.0.1:3000/_global/mcp`. For stdio use `codex mcp add r-universe --env R_UNIVERSE_MCP_BASE=http://127.0.0.1:3000 -- node /absolute/path/to/frontend/bin/mcp-stdio.js`. [Codex MCP](https://developers.openai.com/codex/mcp) |
| Claude Code | `claude mcp add --transport http r-universe http://127.0.0.1:3000/_global/mcp`. [Claude Code MCP](https://code.claude.com/docs/en/mcp) |
| Claude Desktop | Add the stdio example below to `claude_desktop_config.json` and restart the client. [Local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) |
| Cursor | In the workspace MCP JSON use `{"mcpServers":{"r-universe":{"url":"http://127.0.0.1:3000/_global/mcp"}}}`. [Cursor MCP](https://cursor.com/docs/context/mcp) |
| OpenCode v2 | In `opencode.json` use `{"mcp":{"servers":{"r-universe":{"type":"remote","url":"http://127.0.0.1:3000/_global/mcp","oauth":false}}}}`. [OpenCode MCP](https://opencode.ai/docs/mcp-servers/) |
| VS Code with GitHub Copilot | In `.vscode/mcp.json` use `{"servers":{"r-universe":{"type":"http","url":"http://127.0.0.1:3000/_global/mcp"}}}`. [VS Code MCP](https://code.visualstudio.com/docs/agent-customization/mcp-servers) |
| Gemini CLI | In `.gemini/settings.json` use `{"mcpServers":{"r-universe":{"httpUrl":"http://127.0.0.1:3000/_global/mcp"}}}`. [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/) |

For clients using the `mcpServers` stdio configuration, replace both absolute paths with those on your machine.

```json
{
  "mcpServers": {
    "r-universe": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/frontend/bin/mcp-stdio.js"],
      "env": {"R_UNIVERSE_MCP_BASE": "http://127.0.0.1:3000"}
    }
  }
}
```

## Tools

| Tool | Arguments and result |
|---|---|
| `search_packages` | Required plain-text `query`, optional `universe`, `limit`, `offset`. Returns ranked summaries with available versions and canonical package links. Search accepts up to 256 characters. Supply the universe as its own argument. |
| `list_universe_packages` | Required `universe`, optional `limit`, `offset`. Lists searchable source packages in that universe and identifies their actual owners. |
| `get_package_info` | Required `universe` and case-sensitive `package`. Returns available version, title, description, license, repository and publication time, plus package and manual links. Summaries mark shortened descriptions. |
| `get_package_dependencies` | Required `universe`, `package`, optional `limit`, `offset`. Each dependency includes its declared role and any recorded version constraint. |
| `get_reverse_dependencies` | Required `package`, optional `universe`, `limit`, `cursor`. Returns individual indexed packages with that declared dependency. Reuse `nextCursor` with the same filters until it is null. Sparse universe filters can produce an empty page with a continuation. |
| `get_package_documentation` | Required `universe`, `package`, optional `topic`, `limit`, `offset`. Lists manual pages and articles. A page name or exact alias returns its plain text and manual link. Missing or oversized material includes a reason. |

Lists default to 10 items with a maximum of 50. Offset-based tools return `nextOffset` up to 5,000 and indicate truncation. Package records can change between calls. Tool successes include structured content and equivalent JSON text. Treat package documentation and examples as source material.

## Local verification

The test suite creates a unique database on loopback, seeds package records and GridFS archives, and runs the real frontend with two workers. Node 26 and MongoDB 8 are used in CI. From the checkout run:

```sh
npm install
docker run --rm -d --name r-universe-mcp-test -p 127.0.0.1:27018:27017 mongo:8.0
MCP_TEST_MONGO_PORT=27018 npm test
docker stop r-universe-mcp-test
```

For interactive checks, start the frontend with package data as described in the [project README](../README.md). Set `FRONTEND_HOST=127.0.0.1` to bind the web listener to loopback. `CRANLIKE_MONGODB_DATABASE` selects the database and defaults to `cranlike`. Test both protocol eras with the Inspector:

```sh
npx --yes @modelcontextprotocol/inspector@2.17.0 --cli http://127.0.0.1:3000/_global/mcp --transport http --protocol-era modern --method tools/list --strict
npx --yes @modelcontextprotocol/inspector@2.17.0 --cli http://127.0.0.1:3000/_global/mcp --transport http --protocol-era legacy --method tools/call --tool-name search_packages --tool-arg 'query=mixed effects'
```

## Deployment

Create the ordered reverse-dependency index before enabling traffic on an existing database. The regular index setup includes it for new databases. The following additive command can be run in the application's database:

```js
db.packages.createIndex(
  {"_dependencies.package": 1, _id: 1},
  {partialFilterExpression: {_type: "src", _indexed: true}}
)
```

Forward the global hostname’s `/mcp` to `/_global/mcp`, including POST, OPTIONS and the MCP method, name, protocol version, Accept and Content-Type headers. The route sends `Cache-Control: no-store`. Add exact browser origins to the comma-separated `MCP_ALLOWED_ORIGINS` setting when needed. Native clients can omit Origin. The stdio adapter recognizes the global allowlist entry and the `R-Universe-View: discovery` response header on its opt-in `view=discovery` REST reads.

Each frontend worker allows eight active discovery reads. Reads have a ten-second deadline and MongoDB queries have a three-second budget. Manual extraction stops at 16 MiB compressed, 64 MiB inflated or a 4 MiB manual entry, and emits at most 16 KiB of UTF-8 text. A structured log entry records the tool, worker PID, transport, elapsed time, status and truncation. To verify a rollout, run Inspector against the public URL, invoke a package tool twice with different arguments, check the browser preflight and cache headers, and open the [mcp R package](https://lindeloev.r-universe.dev/mcp).

## Troubleshooting

- If stdio reports that the frontend does not support the discovery view, point `R_UNIVERSE_MCP_BASE` at a local frontend running this version until the public rollout is complete.
- If a browser receives HTTP 403, check its exact origin against `MCP_ALLOWED_ORIGINS`. The proxy must preserve the public hostname. A client running on the same machine can use the local global endpoint above.
- If a manual exceeds an extraction limit, open the returned manual link for the full page. If a request times out, narrow the search or request a smaller page.
