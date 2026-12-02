# Squid Protocol

## Local development

1. Copy [`.env.example`](.env.example) to `.env` and fill in the required values.
2. Configure the target network in [`src/config.json`](src/config.json).
3. Start PostgreSQL:

   ```
   docker compose up -d
   ```

4. Run the processor for your target network (builds, migrates, and starts indexing):

   - **Mainnet:** `npm run squid:ethereum`
   - **Sepolia:** `npm run squid:ethereumSepolia`

5. Start the GraphQL API in a separate terminal:

   ```
   sqd serve
   ```

   Playground: http://localhost:4000/graphql

## Deploying to SQD Cloud

Deployments are automated with the [Deploy Squid](.github/workflows/deploy_squid.yaml) GitHub Actions workflow.

### Prerequisites

- Add a `SQUID_AUTH_TOKEN` repository secret with a valid [Subsquid Cloud](https://app.subsquid.io/) auth token.

### Deploy via GitHub Actions

1. Open **Actions** → **Deploy Squid** → **Run workflow**.
2. Under **Use workflow from**, pick the branch that contains this workflow (any branch is fine).
3. Set the inputs:
   - **branch** — branch to checkout, build, and deploy (default: `main`). Set this to a feature branch name to deploy code that is not on `main`.
   - **version** — deployment slot passed to `sqd deploy -s` (e.g. `0-1-3`).
4. Run the workflow.

The workflow checks out the selected branch, builds the project, and deploys to the **holdex** organization as **nara-squid**:

```
sqd deploy . -o holdex -n nara-squid -s <slot> --allow-manifest-override --no-interactive --allow-update
```

### Deploy locally

With the Subsquid CLI authenticated (`sqd auth`):

```
npx sqd deploy . -o holdex -n nara-squid -s <slot> --allow-manifest-override --no-interactive --allow-update
```

Replace `<slot>` with the target deployment slot.


## Data source: SQD Portal, with JSON-RPC failover

The processors read blocks from the SQD Portal and move to an ordinary JSON-RPC node by
themselves while the Portal is down (`src/common/failoverPortalClient.ts`). Handlers and the
database are the same either way; each move resumes from the block after the last one
delivered, with its hash as the parent, so a reorg across a move is still caught.

- **Move to the node:** a Portal request fails, or the Portal delivers no new block for 20 s at
  the chain head (60 s while catching up) while the node is at least two blocks ahead. A restart
  during an outage moves within the 5 s timeout of the first Portal head request.
- **Move back:** 60 s after moving away the client asks the Portal for its head (in the
  background, 5 s timeout) and moves back once the Portal answers at or past the squid's block.
- **Back-off:** a Portal that fails again within 15 minutes of a move back waits twice as long
  before the next check, up to 15 minutes.
- Every move is a `warn` line from `sqd:data-source`, with the reason.

The rules follow Envio HyperIndex's RPC fallback (20 s at the head, 60 s while syncing, retry
the primary after 60 s: https://docs.envio.dev/docs/HyperIndex/rpc-sync) and the increasing
reset timeout of a circuit breaker
(https://learn.microsoft.com/azure/architecture/patterns/circuit-breaker).

| Env | Effect |
|-----|--------|
| `SQD_DATA_SOURCE` | `auto` (default): Portal with RPC failover. `portal`: Portal only. `rpc`: JSON-RPC only. Empty counts as unset. |
| `SQD_DATA_SOURCE_<NETWORK>` | Same, for one network only (`ETHEREUM`, `ETHEREUM_SEPOLIA`); overrides `SQD_DATA_SOURCE`. |
| `SQD_FAILOVER_HEAD_STALL_MS` / `SQD_FAILOVER_SYNC_STALL_MS` | Portal silence that triggers a move, at the head / while catching up (default 20000 / 60000). |
| `SQD_FAILOVER_RETRY_MS` / `SQD_FAILOVER_MAX_RETRY_MS` | Wait before asking the Portal again, and its cap after doubling (default 60000 / 900000). |
| `SQD_PORTAL_URL_<NETWORK>` | Use another Portal dataset URL. |
| `SQD_RPC_LOGS_RANGE` | Blocks per `eth_getLogs` below the finalized head (default 1000, halved when the node refuses). |
| `SQD_RPC_POLL_INTERVAL_MS` | Head poll interval at the chain tip (default 3000). |
| `NARA_SKIP_CHART_BACKFILL=true` | Skip the recompute of every daily supply/APY chart point that runs on the first head batch after each restart (about 20 sequential RPC calls per point, 200+ points per network). Existing points stay as they are. |

The node is the one the handlers use: `RPC_URL_<NETWORK>` if set, else the SQD Cloud RPC addon
(`RPC_ETH_HTTP`, `RPC_ETH_SEPOLIA_HTTP`). Finalized blocks are read with ranged `eth_getLogs`;
newer blocks one at a time by block hash, checked to link by parent hash, with reorgs handed to
the processor as forks. The finalized head comes from the `finalized` block tag (head minus
`SQD_RPC_FINALITY_CONFIRMATION`, default 75, if the node lacks it). The node must serve
`eth_getLogs` for every block since the processor stopped: keyless public nodes that only keep
recent state (publicnode: "Archive requests require a personal token") will not do.
