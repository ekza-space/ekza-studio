# Paid avatar checkout gateway

Ekza Hub uses this server route for avatar orders, payment proofs and private downloads. The Avatar Pipeline verifies payments and runs Blender jobs. Registry stores VRMs that buyers save as private drafts. The API contract and pilot commands live in [Avatar Pipeline](https://github.com/ekza-space/ekza-avatar-pipeline/blob/main/docs/studio-checkout-contract.md).

## Server configuration

Run a Node 24.11+ Studio server build with `STUDIO_STATIC_EXPORT` and `ANIMATOR_STATIC_EXPORT` unset. The scoped build and start commands are `pnpm --filter web build` and `pnpm --filter web start`. The static Studio editor can stay on its existing host while Hub points to the companion server.

Configure the Studio server with the following variables.

| Variable | Value |
| --- | --- |
| `AVATAR_CHECKOUT_ENABLED` | Set to `1` to opt in. The route defaults to disabled. |
| `AVATAR_STUDIO_REGISTRY_ORIGIN` | Registry origin used to verify Hub sessions. |
| `AVATAR_PIPELINE_ORIGIN` | Avatar Pipeline API origin. The gateway adds the `/v1` prefix. |
| `AVATAR_STUDIO_ASSERTION_KEY_ID` | Active key ID also registered in Avatar Pipeline's `AVATAR_STUDIO_ASSERTION_KEYS`. |
| `AVATAR_STUDIO_ASSERTION_KEY` | Matching dedicated secret, encoded as unpadded base64url with at least 32 decoded bytes. |

Use HTTPS origins without paths. HTTP is accepted for loopback testing. Keep the signing secret in server-only configuration. Hub and Registry use `EKZA_STUDIO_AVATAR_GATEWAY_ORIGIN` to reach this Node server. Apply the generated-avatar migrations in Registry before testing private draft imports.

The gateway forwards the buyer's bearer token to Registry for session verification. It signs the verified account ID, method, target and body for the Pipeline request. It sends private responses with `Cache-Control: private, no-store`.

## Pilot checks

1. Check `GET /api/avatar/catalog` without authorization. Expect 404 with checkout disabled and 401 when it is enabled.
2. Sign in to Hub with a test account and confirm it loads the testnet catalog. Create an order, exercise payment verification and download the rendered VRM. Confirm another account cannot read the order or its artifacts.
3. Save the VRM as a private draft and verify that reopening the order links to the same draft. Use the test environment's published test terms and testnet wallet funds. Follow the [pilot guide](https://github.com/ekza-space/ekza-avatar-pipeline/blob/main/docs/local-paid-pilot.md) for chain and worker checks.
