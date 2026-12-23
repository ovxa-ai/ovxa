# Deployment

**Local is the only supported and tested deployment.** `make dev` runs it with Docker Compose. Nothing has been deployed to a cloud, and there is no infrastructure code yet.

## What a server deployment would need

The planned shape is AWS with OpenTofu: ECS Fargate for the API, dashboard and workers, RDS for PostgreSQL, S3 for recordings, and GitHub Actions with OIDC instead of stored keys. It needs a separate decision, because it costs money.

The server already reads all settings from the environment (`ovxa serve --help` lists them). For anything outside your own machine:

- Leave `OVXA_INSECURE_COOKIES` unset and put TLS in front.
- Leave `OVXA_S3_ENDPOINT` and the access keys unset, so that the standard AWS credential chain is used. This path has not been tested against AWS.
- Run `ovxa migrate` with the schema owner's URL as a separate step. The running server does not need it.
- Never run `seed-demo`.
- Generate `OVXA_SIGNING_KEY` and `OVXA_WORKER_TOKEN` with at least 32 random characters.
- Give the workers a network that reaches only the API and the application under test.

The dashboard image has the API address built in: `--build-arg OVXA_API_URL=…`.
