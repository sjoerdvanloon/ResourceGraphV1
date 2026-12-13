# Deployment

| What | Where | Deploys |
| --- | --- | --- |
| The site, `resourcegraph.sjoerdvanloon.nl` | Vercel, project `resourcegraphv1` ([`vercel.json`](../vercel.json)) | a push to `main` |
| The C# worker, `arrange.sjoerdvanloon.nl` | Render, service `resourcegraph-worker`, Frankfurt ([`render.yaml`](../render.yaml), [`dotnet/Dockerfile`](../dotnet/Dockerfile)) | a push to `main` that changes the worker |
| The site's server part (`/api/*`: the sign-in, keys to view the online worker's runs, and [`/admin`](https://resourcegraph.sjoerdvanloon.nl/admin)) | Vercel, the same project ([`server/`](../server)) | with the site |
| The worker's runs and keys | Neon, project `resourcegraph`, Frankfurt | `npm run online:setup` |

The online worker runs the sample in `dotnet/samples/CaseManagement.Worker`: its case system is made up and lives in the
worker's memory. A restart empties it; a destroy still succeeds after that, because deleting something that is gone does.

## Settings

Every value lives in Infisical (EU cloud, project `resourcegraph`, environment `prod`). Names and meaning:
[`settings.json`](../settings.json).

| Setting | Made by | Read by |
| --- | --- | --- |
| `ARRANGE_MIGRATION_DATABASE_URL` | copied from Neon once | `online:setup` and `online:key`, on your own computer. Never in Render |
| `ARRANGE_DATABASE_URL` | `npm run online:setup` | the worker. Copied from Infisical to Render by hand: Infisical's syncs are all in use |
| `ARRANGE_SITE_DATABASE_URL`, `ARRANGE_URL`, `SIGNIN_ISSUER`, `SIGNIN_APP`, `SIGNIN_SESSION_SECRET`, `APP_ORIGIN` | `npm run online:setup -- --site` | the site. Copied to Vercel by `npm run online:settings:push` |
| `ALLOWED_EMAILS` | typed in Infisical | the site: who may sign in. Copied to Vercel the same way |
| `ERRORLOG_ENDPOINT`, `ERRORLOG_INGEST_TOKEN`, `ERRORLOG_APPLICATION_ID`, `ERRORLOG_ENVIRONMENT`, `FEEDBACK_SERVICE_URL`, `FEEDBACK_SECRET_KEY` | `npm run register -- resourcegraph` in LibraryTrackerV1 | the site: error reports and the feedback dialog, each off without its settings. Copied to Vercel the same way |
| `ARRANGE_REQUIRE_KEYS` | [`render.yaml`](../render.yaml) | the worker. Also on in the container itself |

## Setting it up once

1. **Neon:** make the project `resourcegraph` in Frankfurt.
2. **Infisical:** make the project `resourcegraph`. In `prod`, add `ARRANGE_MIGRATION_DATABASE_URL`: in Neon, **Connect**,
   and copy the connection string. The project's id is in [`.infisical.yaml`](../.infisical.yaml).
3. `npm run online:setup` makes the tables and the role `arrange_worker`, which can use the tables but not change them or
   make keys, and writes `ARRANGE_DATABASE_URL` to Infisical.
4. **Render:** **New → Blueprint**, choose this repository, and paste `ARRANGE_DATABASE_URL` from Infisical.
5. **DNS** (OVH): the CNAME that Render shows for `arrange.sjoerdvanloon.nl`.
6. `npm run --silent online:key -- "My computer" | Set-Clipboard` makes a key. Once the site runs, make, rotate and revoke
   keys on [`/admin/api-keys`](https://resourcegraph.sjoerdvanloon.nl/admin/api-keys) instead.
7. **Sign-in on the site:** add `resourcegraph` to `service/apps.mjs` in SignInKitV1, with the return address
   `https://resourcegraph.sjoerdvanloon.nl/api/auth/central/return`. Run `npm run online:setup -- --site`, fill in
   `ALLOWED_EMAILS` in Infisical, run `npm run online:settings:push` (once before that: `vercel link`), and deploy the
   site: a push to `main`, or Redeploy in Vercel.
8. **ErrorLog and FeedbackKit:** in LibraryTrackerV1, `npm run register -- resourcegraph --policy=<file> --apply`, with the
   output of `npm run errorlog:policy` as the file. Then copy the settings to Vercel and redeploy, as in step 7.

Then check `https://arrange.sjoerdvanloon.nl/version.json` (the commit) and `/api/health` (200, `ready`).

## Later

- **A change to the tables** (a higher `SchemaVersion` in `PostgresRunStore.cs`): run `npm run online:setup -- --tables`
  before merging to `main`. Otherwise the new worker refuses to start, and Render keeps the old one running.
- **A new password for the worker:** `npm run online:setup`, then paste the new `ARRANGE_DATABASE_URL` in Render
  (**Environment**). The old one stops working at once.
- **A changed setting of the site:** change it in Infisical, run `npm run online:settings:push`, and redeploy.
- **A deploy during a run:** the old worker gets about a minute, and then ends the run. Its resources stay on record, so
  the run can be destroyed by its id.
- **Always on:** `plan: starter` in `render.yaml` ($7 a month). On the free plan the first call after 15 quiet minutes
  waits about a minute.
- **What it uses:** a run of 1000 cases and its destroy take about 60 MB of memory and 6 MB in the database. Runs are
  deleted after 90 days.
- **Uptime checks** should read `/version.json`. `/api/health` asks the database, which then never sleeps, and Neon's
  free hours run out before the month does.
