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


## Data source: SQD Portal or JSON-RPC

The processors read blocks from the SQD Portal. If the Portal is down, switch a processor to
an ordinary Ethereum JSON-RPC node; handlers and the database stay the same, and the processor
resumes from its last block.

| Env | Effect |
|-----|--------|
| `SQD_DATA_SOURCE=rpc` | Read blocks from JSON-RPC instead of the Portal (default `portal`). |
| `SQD_DATA_SOURCE_<NETWORK>` | Same, for one network only (`ETHEREUM`, `ETHEREUM_SEPOLIA`); overrides `SQD_DATA_SOURCE`. |
| `SQD_PORTAL_URL_<NETWORK>` | Use another Portal dataset URL. |
| `SQD_RPC_LOGS_RANGE` | Blocks per `eth_getLogs` below the finalized head (default 1000, halved when the node refuses). |
| `SQD_RPC_POLL_INTERVAL_MS` | Head poll interval at the chain tip (default 3000). |
| `NARA_SKIP_CHART_BACKFILL=true` | Skip the recompute of every daily supply/APY chart point that runs on the first head batch after each restart (about 20 sequential RPC calls per point, 200+ points per network). Existing points stay as they are. |

In RPC mode the node is the one the handlers use: `RPC_URL_<NETWORK>` if set, else the SQD
Cloud RPC addon (`RPC_ETH_HTTP`, `RPC_ETH_SEPOLIA_HTTP`). Finalized blocks are read with ranged
`eth_getLogs`; newer blocks one at a time by block hash, checked to link by parent hash, with
reorgs handed to the processor as forks. The finalized head comes from the `finalized` block
tag (head minus `SQD_RPC_FINALITY_CONFIRMATION`, default 75, if the node lacks it). The node must
serve `eth_getLogs` for every block since the processor stopped: keyless public nodes that
only keep recent state (publicnode: "Archive requests require a personal token") will not do.

Switch back by removing `SQD_DATA_SOURCE`; the Portal resumes from the same block.
