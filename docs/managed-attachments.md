# Bridge-managed attachments

The bridge operator supplies a private, path-style S3-compatible bucket and owns the storage account and its charges. The bridge signs requests locally with the standalone `aws4` library. All storage requests go to the configured endpoint.

## Fly.io deployment with Tigris

Create a dedicated **private** Tigris bucket for the Fly app during a deployment window. Fly supplies the app's `BUCKET_NAME`, `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and signing region. These are Tigris credentials billed to the Fly organization. Check for existing storage bindings first because provisioning can replace these app secrets. If the app already uses these names for another bucket, use the explicit settings below with dedicated attachment credentials. [Fly object storage](https://fly.io/object-storage/)

```sh
fly storage create --app vicoop-bridge-server --name <unique-private-bucket-name>
fly secrets set --stage VICOOP_ATTACHMENT_PROVIDER=tigris --app vicoop-bridge-server
```

Deploy the server image through the existing `Deploy Server` workflow. The release Machine runs `check:attachment-store` against the private bucket before the server rolls out. It writes a 32-byte probe under a fresh key, checks rejection of an incorrect checksum and a repeated PUT, verifies signed and anonymous reads, and deletes the probe. A failed check stops the release. Deployments with attachments disabled skip the storage check. Fly Machines keep no attachment files on their disks. Built-in workers reach Tigris directly over public HTTPS. [Fly release commands](https://fly.io/docs/reference/configuration/#the-deploy-section)

To disable new transfers in Tigris mode, unset `VICOOP_ATTACHMENT_PROVIDER` and deploy. Authorized reads of existing managed references and the hourly expiry sweep require a configured store. Keep the private bucket and credentials available throughout the retention or recovery window.

## Other S3-compatible providers

| Server setting | Value |
| --- | --- |
| `VICOOP_ATTACHMENT_ENDPOINT` | Provider's HTTPS endpoint, reachable by the bridge, workers and callers. HTTP loopback is supported for local testing. |
| `VICOOP_ATTACHMENT_BUCKET` | Existing private bucket. Leave unset to disable managed attachments. |
| `VICOOP_ATTACHMENT_ACCESS_KEY`, `VICOOP_ATTACHMENT_SECRET_KEY` | Provider-issued object credentials scoped to read, write and delete under `attachments/*`. |
| `VICOOP_ATTACHMENT_REGION` | Provider's SigV4 signing region. Defaults to `us-east-1`. |

The configured store must enforce signed content length and type, SHA-256 checksums and create-only PUT (`If-None-Match: *`). HEAD must return the stored SHA-256 checksum. Use a dedicated unversioned bucket, or configure lifecycle expiration of noncurrent versions and delete markers. To verify a provider, run `pnpm exec tsx scripts/managed-files-smoke.ts` from `packages/server` with a disposable PostgreSQL database (`DATABASE_URL`) and bucket.

Both endpoints negotiate `managed-files-v1` over the authenticated WebSocket. Without a configured bucket or a capable client, existing inline messages and historical task records continue to work. When enabled, the client queues output file parts after it has captured their bytes locally. It uploads directly, confirms with the bridge, and publishes each artifact under its original ID before completing the task. A failed transfer fails the task. Reliable replay carries the object reference. Ordinary small inputs may still use inline bytes.

## Caller upload

Discover the reserve endpoint in `capabilities.extensions` on the Agent Card under `https://vicoop.ai/extensions/managed-files/v1`. Use the same agent credentials and authentication headers as a message send.

1. POST JSON to `/agents/{agentId}/attachments` with `size` in bytes, `mediaType` and lowercase hexadecimal `sha256`. The bridge returns HTTP 201 with `uploadUrl`, `headers` and `uri`. Anonymous callers cannot reserve input uploads.
2. PUT the exact bytes directly to `uploadUrl` with the returned headers and matching Content-Length. A browser supplies Content-Length for a Blob of known size. Configure bucket CORS if browser clients need direct transfers. Send the caller bearer token only to the bridge.
3. Put `uri` in an A2A file part, alongside its filename and media type. Use `file.uri` for v0.3 JSON-RPC or `Part.url` for v1.0. This opt-in extension uses an opaque reservation URI until the bridge binds it to the sending caller, agent registration and task. The worker receives a short-lived storage GET URL. For caller containers, ordinary external images require [operator-approved HTTPS origins](caller-runtime.md#signed-https-image-inputs). Managed storage origins do not need to be on that list. Claude and OpenClaw support images and PDF, Codex supports images. The built-in readers accept up to 5 MiB per file, with up to 16 managed references per message. Caller containers request a fresh download URL after queue admission, just before reading each input. The built-in workers require an HTTPS storage hostname that resolves to public IP addresses. Loopback and private addresses are supported by the storage smoke test's echo worker only for input reads.

## Access and retention

Output reservations require the authenticated agent connection and its assigned execution. The bridge checks object size and checksum and binds the confirmed object to its task. Authorized A2A responses, including a later GetTask, carry a fresh presigned GET URL. The private database stores durable references. A signed URL grants access to anyone holding it until expiry.

PUT and GET URLs last five minutes. Reservations expire after one hour. Confirmed files expire after 30 days. Expired objects and their metadata are swept hourly. After expiry the task retains the reference and the bridge stops signing it. Each caller scope per agent can reserve 256 objects or 256 MiB in total, with a 64 MiB per-file maximum. Public-agent output uses the agent's shared anonymous quota. Backend file limits still apply. Bridge-managed transfers do not require storage credentials on the caller or worker.
