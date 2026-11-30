# TeslaLink signed vehicle commands: implementation spec

**Source.** The protocol logic comes from `teslamotors/vehicle-command`. Code was read on `main` on 2026-11-30. Proto files are pinned to commit `f7be19ab11ff61758f83cf63a468c853d1131051` (2026-11-04, "protobuf: add detached AES-GCM signature definitions"), the latest commit to touch `pkg/protocol/protobuf`. I checked that on the GitHub commits page.

**Tags used throughout:**
- `[code: file]` is Go source.
- `[doc]` is `pkg/protocol/protocol.md`.
- `[derived]` is a value I computed from the code's construction. It is not in the repository.
- `[TeslaLink]` is a design decision for this app, not source behaviour.
- "not stated" means the repository does not say.

**Verification.** Every vector from the source and every derived value below was reproduced with Node 22 `crypto` by the research scripts (not kept in the repo). The same vectors are now checked by TeslaLink's tests in `web/api/_lib/vcp/*.test.ts`.

### How the four reports' conflicts were resolved (each one re-read on GitHub)

| Conflict | Resolution | What I checked |
|---|---|---|
| `session_info` hex | The go-crypto report has a typo (`…a6aaaa0e95…`). The correct value is `…d877d3a6aaa0e955…`. | protocol.md, quoted in two halves. The HMAC tag verifies only with the correct value. |
| Cabin temperature payload | `ChangeClimateTemp` sets `Level = TEMP_MAX` as well as the driver and passenger temperatures. The protos-licence vector without a level (21.5 °C) is **superseded**. | `pkg/vehicle/climate.go` |
| Trunk and frunk move type | `OpenTrunk`, `ActuateTrunk` and `OpenFrunk` send **MOVE (1)**, not OPEN (3). `CloseTrunk` sends CLOSE (4). The protos-licence OPEN vectors are not used. | `pkg/vehicle/actions.go` |
| Who sets `RoutableMessage.flags` | `getReceiver` sets `Flags: v.Flags`, with `var DefaultFlags = uint32(1 << universal.Flags_FLAG_ENCRYPT_RESPONSE)`, which is 2. | `pkg/vehicle/vehicle.go` |
| Response AAD | The doc says the AAD is the serialized metadata. The code uses **SHA256** of it: `meta := newMetadata()` … `return meta.Checksum(nil)`. **Follow the code.** | `internal/authentication/peer.go` `responseMetadata`; `signer.go` `Decrypt` |
| Handshake request contents | It sets only `ToDestination` and `SessionInfoRequest{PublicKey}`, and is sent with `connector.AuthMethodNone`. There is no challenge and no flags. | `internal/dispatcher/dispatcher.go` `SessionInfoRequest` / `RequestSessionInfo` |
| Session-info challenge | The client uses `session.processHello(message.GetRequestUuid(), sessionInfo, tag)`. The reference verifier signs session info in error replies with `message.GetUuid()`. | `dispatcher.go` `checkForSessionUpdate`; `verifier.go` |
| Detached fallback | `AuthorizeHMAC` calls `if s.SupportsDetached { return s.EncryptDetach(...) }` with no fallback. A varint command gets `errCodeDecoding "invalid protobuf command type"`. `authorize` swallows that error and loops until the context ends. The doc says: "Currently, only `UniversalMessage.DOMAIN_INFOTAINMENT` supports detached encryption." | `signer.go`; `internal/dispatcher/session.go`; protocol.md |
| HMAC accepted when detached is advertised | Yes. The reference verifier's `Verify` switch accepts HMAC, GCM and detached, and never checks its flags. | `internal/authentication/verifier.go` |
| Wake over Fleet API | `if oapi, ok := v.conn.(connector.FleetAPIConnector); ok { return oapi.Wakeup(ctx) }`. The wake body is the JSON literal `null`. `Wakeup` returns after the first 200 even if the state is not `online`. | `vehicle.go`; `pkg/connector/inet/inet.go` |
| Counter on epoch change | The doc says the client "MUST NOT rollback its anti-replay counter unless the epoch changes", which allows a reset. The code only ever raises it: `if s.counter < info.Counter { s.counter = info.Counter }`. **Follow the code.** | `signer.go` `UpdateSessionInfo` |
| `MaxResponseLength` | `const MaxResponseLength = 100000` | `pkg/connector/connector.go` |

---

## 1. Protobuf: files, tooling, generation, attribution

### 1.1 Files to vendor

Vendor all nine files, **unmodified**. `car_server.proto` pulls in the rest through `vehicle.proto`. They all use `syntax = "proto3"`. Pinned URL pattern:

```
https://raw.githubusercontent.com/teslamotors/vehicle-command/f7be19ab11ff61758f83cf63a468c853d1131051/pkg/protocol/protobuf/<file>
```

| File | Package | Imports |
|---|---|---|
| `universal_message.proto` | `UniversalMessage` | `signatures.proto` |
| `signatures.proto` | `Signatures` | — |
| `vcsec.proto` | `VCSEC` | `keys.proto`, `errors.proto` |
| `car_server.proto` | `CarServer` | `vehicle.proto`, `signatures.proto`, `common.proto`, `google/protobuf/timestamp.proto` |
| `vehicle.proto` | `CarServer` | `google/protobuf/timestamp.proto`, `vcsec.proto`, `common.proto`, `managed_charging.proto` |
| `common.proto` | `CarServer` | — |
| `errors.proto` | `Errors` | — |
| `keys.proto` | `Keys` | — |
| `managed_charging.proto` | `ManagedCharging` | — |

- Also fetch `LICENSE` (Apache-2.0) from the same SHA **byte for byte**. Don't retype it.
- `google/protobuf/timestamp.proto` is not vendored. Local `protoc` (libprotoc 36.2, `/opt/homebrew/bin/protoc`) finds it in `/opt/homebrew/include`, and protoc-gen-es imports it from `@bufbuild/protobuf/wkt`.

### 1.2 Tooling

The choice is **protobuf-es v2**, recommended by the protos-licence report:
- Its oneofs are typed `{case, value}` unions and are always encoded, which Unlock (`RKEAction = 0` in a oneof) and the empty-message commands depend on.
- It is ESM-native and pure JS at runtime.
- `protoc` is needed only at development time.

```sh
cd ~/TeslaLink/web
npm install --save-exact @bufbuild/protobuf@2.17.0
npm install --save-dev --save-exact @bufbuild/protoc-gen-es@2.17.0
```

The 2.17.0 versions come from the report; I did not re-check them on npm. Pin both packages to the same version.

Add this script to `package.json`. `build` must **never** call `protoc`, because Vercel doesn't have it.

```json
"proto:gen": "rm -rf api/_lib/vcp/gen && mkdir -p api/_lib/vcp/gen && protoc --plugin=protoc-gen-es=./node_modules/.bin/protoc-gen-es --proto_path=proto/vehicle-command --es_out=api/_lib/vcp/gen --es_opt=target=ts,import_extension=js proto/vehicle-command/*.proto"
```

- `--proto_path` must be the vendored folder itself, because the imports are bare file names.
- Commit the nine generated `*_pb.ts` files.
- The output sits under `api/_lib/`. The underscore stops Vercel from turning it into a function, and keeping it there keeps it out of the browser bundle.
- The output is inside tsconfig `include` (strict, `noUnusedLocals`). If the TS 7 typecheck fails on generated code, add `ts_nocheck=true` to `--es_opt`. Whether it fails is unverified.

**Suggested layout [TeslaLink]:**
- `web/proto/vehicle-command/`: the 9 `.proto` files, `LICENSE`, and a `SOURCE.md` with the URL and SHA.
- `web/api/_lib/vcp/`: `keys.ts`, `metadata.ts`, `session.ts`, `sign.ts`, `response.ts`, `fleet.ts`, `commands.ts`, `gen/`.

### 1.3 Generated names

These are expected names. **Confirm them against the generated code.**
- protobuf-es exports each file separately with no package prefix. `OperationStatus_E` exists three times (UniversalMessage, VCSEC, CarServer) and `SignatureType` twice (Signatures, VCSEC), so use namespace imports: `import * as um from "./gen/universal_message_pb.js"`.
- Field names follow protoCamelCase:
  - `protobuf_message_as_bytes` → `protobufMessageAsBytes`
  - `sub_sigData` → `subSigData`
  - `AES_GCM_Personalized_data` → `AESGCMPersonalizedData`
  - `HMAC_Personalized_data` → `HMACPersonalizedData`
  - `AES_GCM_Response_data` → `AESGCMResponseData`
  - `AES_GCM_Detached_data` → `AESGCMDetachedData`
  - `session_info_tag` → `sessionInfoTag`
  - `RKEAction` stays `RKEAction`
- Enum prefixes are stripped only when every value starts with the enum name in snake case:
  - Stripped: `Domain.VEHICLE_SECURITY`, `Tag.EPOCH`, `SignatureType.HMAC_PERSONALIZED`.
  - Kept: every `*_E` enum (`RKEAction_E.RKE_ACTION_UNLOCK`, `MessageFault_E.MESSAGEFAULT_ERROR_BUSY`, …), plus `Flags` and `Session_Info_Status`.
- 64-bit fields become `bigint`. None of them appear in the commands below.

### 1.4 Encoding rules that matter

- Oneof members and singular message fields must be written even when they are zero or empty. Unlock is `10 00`; Flash is `…d2 01 00`. Implicit-presence scalars that are *not* in a oneof are omitted at their default. That is correct: Climate off is `12 02 52 00` and Sentry off is `12 03 f2 01 00`.
- Signatures cover the payload bytes **exactly as placed in field 10** plus the metadata. They do **not** cover the envelope. Serialize the payload once and sign those same bytes. Envelope field order does not matter. protobuf-es may order fields differently from Go, and the doc's own example puts field 51 before field 10.

### 1.5 Attribution (Apache-2.0 §4)

- **LICENSE.** Ship the byte-exact copy beside the vendored protos.
- **Copyright and NOTICE.** The LICENSE appendix is the unfilled template, so no copyright holder is stated. The repo has no NOTICE file and no SPDX or copyright headers, so there is nothing to carry over beyond the URL and SHA.
- **Modified-file notice.** Every TS file ported from Go gets a header, for example: `// Ported from teslamotors/vehicle-command internal/authentication/signer.go @ f7be19ab (Apache-2.0); modified: translated to TypeScript for TeslaLink.`
- **Generated files.** They embed descriptors from the protos, so keep them under the same attribution.
- **Trademarks (§6).** The licence grants no trademark rights. That fits the existing Fleet API terms note: no "Tesla" in the app name.

---

## 2. Key handling

### 2.1 Loading the app's private key

`[TeslaLink]` Read the PEM from a new setting, for example `COMMAND_KEY_PEM`, through the existing `setting()` helper in `api/_lib/supabase.js`. No private-key loading exists in the codebase yet.

Go `LoadExternalECDHKey` [code: native.go]:
1. `pem.Decode`.
2. If the block type is `"EC PRIVATE KEY"`, it uses `x509.ParseECPrivateKey` (SEC1). Otherwise it uses `x509.ParsePKCS8PrivateKey`, and the result must be ECDSA.
3. It rejects any curve that isn't P-256: `if ecdsaPrivateKey.Curve != elliptic.P256() {`.

Node equivalent (verified on the doc's SEC1 PEMs):

```ts
const ko = crypto.createPrivateKey(pem);           // accepts SEC1 "EC PRIVATE KEY" and PKCS#8 "PRIVATE KEY"
if (ko.asymmetricKeyType !== "ec") throw …;
const jwk = ko.export({ format: "jwk" });
if (jwk.crv !== "P-256") throw …;
const d = Buffer.from(jwk.d!, "base64url");        // 32-byte scalar
const C = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]); // 65 bytes
```

### 2.2 Encoding the public key sent to the car

- **Format.** `ENCODE_PUBLIC(C)` is the 65-byte uncompressed point `04 || X(32, big-endian) || Y(32, big-endian)`. Go: `elliptic.Marshal(publicKey, publicKey.X, publicKey.Y)`.
- **Where it goes:**
  - `SessionInfoRequest.public_key`, field 1, in the handshake.
  - `SignatureData.signer_identity(1).public_key(1)` on every signed command.
- **Startup self-check [TeslaLink].** C must equal the last 65 bytes of the SPKI DER of `web/public/.well-known/appspecific/com.tesla.3p.public-key.pem`. I checked that file: it is `-----BEGIN PUBLIC KEY-----`, EC P-256, a 91-byte DER. If they differ, the car will never recognise the key.

### 2.3 Vehicle key, shared key and subkeys [code: native.go; KAT]

1. **Vehicle key.** `V` is `SessionInfo.publicKey` (65 bytes). Reject it unless the length is 65 and `V[0] == 0x04`; Go `elliptic.Unmarshal` returns nil and the code returns `ErrInvalidPublicKey`.
2. **Shared secret.** `Sx = ECDH(d, V)` uses only the x-coordinate, as 32 bytes big-endian, left-zero-padded (`sharedX.FillBytes`).
   - Node: `const e = crypto.createECDH("prime256v1"); e.setPrivateKey(d); const Sx = e.computeSecret(V);`
   - This always returns 32 bytes, left-padded. Verified with Tesla's `TestSharedSecretPadding`.
   - It throws on an invalid point. Treat that as `ErrInvalidPublicKey`.
3. **`K = SHA1(Sx)[0:16]`.** This is the AES-128-GCM key; `const SharedKeySizeBytes = 16`.
4. **`SESSION_INFO_KEY = HMAC-SHA256(key=K, msg="session info")`.** It is used to verify session info.
5. **`K' = HMAC-SHA256(key=K, msg="authenticated command")`.** This is the key for command HMACs.
   - Labels from [code: crypto.go]: `labelSessionInfo = "session info"`, `labelMessageAuth = "authenticated command"`.
   - Go `NewHMAC(label) = hmac.New(sha256.New, subkey(label))`, with `subkey(label) = HMAC-SHA256(K, label)`.
6. **One K per domain.** Each domain (VCSEC and Infotainment) has its own key pair, session, counter and clock [doc].
7. **Don't store K [TeslaLink].** Re-derive it from the stored V and the app key for each request, so no command secret sits at rest.

---

## 3. Session handshake (once per domain: VCSEC = 2, INFOTAINMENT = 3)

### 3.1 Request (`RoutableMessage`, POSTed to `signed_command`)

| Field | Value |
|---|---|
| `to_destination` (6) | `Destination{ domain(1) = D }` |
| `from_destination` (7) | `Destination{ routing_address(2) = 16 random bytes }` |
| `session_info_request` (14) | `SessionInfoRequest{ public_key(1) = C (65 bytes) }`. `challenge(2)` is **not set**. |
| `uuid` (51) | 16 random bytes, from `crypto.randomBytes(16)`. Keep it with the request. |
| `flags` (52) | **not set** |
| `signature_data` (13) | **not set** |

Example built from the doc's values, in field-number order [derived; compare by decoding, not byte equality]:

```
320208033a1212102c907bd76c640d360b3027dc7404efde72430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e9a03101588d5a30eabc6f8fc9a951b11f6fd11
```

### 3.2 Processing the response, in order

1. **Decode.** Base64-decode JSON `response` into a `RoutableMessage`.
2. **Sanity checks.** These mirror Go `dispatcher.process`, which drops a message that fails them:
   - `from_destination` is present and its `domain == D`.
   - `to_destination` is a `routing_address` of exactly 16 bytes, equal to the address we sent.
   - `request_uuid` is 0 or 16 bytes long.
   - `[TeslaLink]` If `request_uuid` is non-empty, it must equal our `uuid`. Go matches non-VCSEC replies by uuid.
3. **Fault.** If `signedMessageStatus(12).signed_message_fault(2) != 0`, go to §6. `UNKNOWN_KEY_ID` (3) means the key is not paired.
4. **Session info.** It is required. Decode it as `Signatures.SessionInfo`:

   | Field | Name | Type |
   |---|---|---|
   | 1 | `counter` | uint32 |
   | 2 | `publicKey` | bytes, 65 |
   | 3 | `epoch` | bytes, 16 |
   | 4 | `clock_time` | **fixed32, little-endian on the wire** |
   | 5 | `status` | |
   | 6 | `handle` | |
   | 7 | `flags` | |

   `status`: 0 is OK. 1 (`KEY_NOT_ON_WHITELIST`) means not paired; Go `GetError` returns `ErrKeyNotPaired`. Any other value is an unknown error.
5. **Tag.** The tag is `signature_data(13).session_info_tag(6).tag(1)`, 32 bytes. If it is absent, discard the reply; Go ignores untagged session info.
6. **Latency.** If more than **10 s** passed since the request was sent, discard. Go: `handler.expired(maxLatency)`, with inet `MaxLatency = 10 * time.Second`.
7. **Verify** [code: native.go `SessionInfoHMAC`; KAT]:

   ```
   K           = derived from SessionInfo.publicKey
                 (first contact: Go derives K from the not-yet-verified key, then checks the HMAC;
                  later updates: publicKey must equal the stored key, else reject — errCodeUnknownKey)
   challenge   = response.request_uuid   (Go: message.GetRequestUuid())
   M_si        = 00 01 06                      TLV(SIGNATURE_TYPE, [SIGNATURE_TYPE_HMAC = 6])   ← 6, not 8
              || 02 <len> <VIN ASCII>          TLV(PERSONALIZATION, VIN)   (no TAG_DOMAIN)
              || 06 <len> <challenge>          TLV(CHALLENGE, …) — OMIT ENTIRELY if request_uuid is absent/empty
              || FF
   expected    = HMAC-SHA256(SESSION_INFO_KEY, M_si || session_info_bytes_exactly_as_received)
   ```

   Compare with `crypto.timingSafeEqual` after an equal-length check. On a mismatch, discard; Go returns `errCodeInvalidSignature`.
   - **Empty `request_uuid`.** protobuf-es decodes an absent bytes field as an empty `Uint8Array`. Treat length 0 as absent: never emit `06 00`.
   - **VCSEC.** Whether VCSEC fills in `request_uuid` in its session-info replies is **not stated**. The doc says VCSEC replies "typically" leave it empty. Following Go's rule is what real cars work with.
8. **Accept.** Store the state in §3.3.

### 3.3 Session state per (VIN, domain)

| Item | Value | Go source |
|---|---|---|
| `vehiclePublicKey` | `SessionInfo.publicKey` (65 B) | `verifierPublicBytes` |
| `epoch` | 16 B | |
| `counter` | uint32 = `SessionInfo.counter` | `NewSigner` |
| `timeZeroMs` | `receivedAtMs − clock_time × 1000` | `ImportSessionInfo`: `signer.timeZero = generatedAt.Add(-time.Duration(info.ClockTime) * time.Second)` |
| `setTime` | `clock_time` | |
| `supportsDetached` | `(SessionInfo.flags & 1) != 0`; bit `SESSION_INFO_FLAG_SUPPORTS_DETACHED_ENCRYPTION = 0` | set **only** in `ImportSessionInfo`, never by `UpdateSessionInfo` |

**Updating from later session info** (error replies). Go `UpdateSignedSessionInfo` verifies the HMAC as in §3.2.7, then runs `UpdateSessionInfo`:
- If `publicKey != stored`, reject.
- `if (epoch != stored.epoch) || (stored.setTime <= clock_time)`, then:
  - `counter = max(counter, info.counter)` (never lowered, even when the epoch changes);
  - `epoch = info.epoch`;
  - `setTime = clock_time`;
  - `timeZeroMs = now − clock_time × 1000`.
- Otherwise ignore it silently: same epoch and an older clock time.

The doc also says to discard session info if the uuid wasn't used "in the last several seconds" (10 s in Go) or if the clock goes backwards within the same epoch.

### 3.4 Persistence and concurrency on Vercel [TeslaLink; required]

- **Table.** Use a table such as `vehicle_command_sessions(vin, domain, vehicle_public_key bytea, epoch bytea, counter bigint, time_zero_ms bigint, set_time bigint, supports_detached bool, updated_at)`.
  - Go's equivalent cache entry is `{created_at, domain, data = ExportSessionInfo()}`.
  - The doc says clients "never incur a penalty by optimistically assuming a cache is valid", so use the cached session, and on an auth fault recover as in §6.
- **Atomic counter reservation, written before the POST:**

  ```sql
  update vehicle_command_sessions set counter = counter + 1, updated_at = now()
  where vin = $1 and domain = $2 and epoch = $3 returning counter
  ```

  A counter is **spent** even if the POST fails or times out. Never reuse one.
- **Serialize commands.** Hold a per-VIN lock (a lease row or an advisory lock) around reserve, sign, POST and handle-reply.
  - The doc says "VCSEC requires that messages arrive in counter order", while Infotainment keeps a sliding window.
  - The Go proxy serializes per VIN ("VCSEC commands fail if they arrive out of order, anyway").
- **Counter rollover.** If the stored counter is `0xFFFFFFFF`, re-handshake. Go's `Encrypt` rejects it ("counter rollover"); Go's HMAC and detached paths do not check, and TeslaLink should check in every path.
- **Lazy sessions.** Create each domain's session only when needed: lock, unlock and trunk need VCSEC; everything else needs Infotainment. The Go proxy starts both before every command.

---

## 4. Signing a command

### 4.1 Envelope (`dispatcher.Send` + `vehicle.getReceiver`)

| Field | Value |
|---|---|
| `to_destination` (6) | `{ domain(1) = D }`. It must be a domain; Go returns `errCodeInvalidDomain` otherwise. |
| `from_destination` (7) | `{ routing_address(2) = 16 random bytes }`. Go uses a fresh value per message for VCSEC and a per-dispatcher value otherwise. `[TeslaLink]` Fresh per POST is fine. |
| `uuid` (51) | 16 random bytes, fresh per message |
| `flags` (52) | **2** (`1 << FLAG_ENCRYPT_RESPONSE`). It must be set before signing, because it is in the metadata. Tesla's `TestGCMFlags` shows that changing it after signing gives `INVALID_SIGNATURE`. |
| `protobuf_message_as_bytes` (10) | plaintext P for HMAC; ciphertext for detached |
| `signature_data` (13) | `signer_identity(1) = KeyIdentity{ public_key(1) = C }` plus one `sig_type` (below) |

### 4.2 Counter and expiry

- **Counter.** `counter = stored counter + 1` (pre-incremented). With session-info counter 6, the first command uses 7, which matches the doc.
- **Expiry.** `expires_at = floor((nowMs + lifetimeMs − timeZeroMs) / 1000)` as uint32. Go:
  ```go
  uint32(time.Now().Add(expiresIn).Sub(s.timeZero) / time.Second)
  ```
  This works out to clock_time + elapsed + lifetime. There is no latency compensation.
- **Lifetime.** Go uses the context deadline, else `var defaultExpiration = 5 * time.Second`. The Go proxy's per-command `DefaultTimeout` is 10 s. `[TeslaLink]` Use `min(remaining time budget, 10 s)`.
- **Bounds.** `expires_at` must be ≤ 2^30 s (`epochLength`); otherwise Go returns `errCodeBadParameter`.
- **Reference verifier rules** (Tesla's Go model of the car):
  - `expiresAt != 0 && expiresAt < now` → `TIME_EXPIRED`.
  - If `counter == 0 || counter < vehicleCounter`, then `expiresAt − now` must be ≤ 30 s (`maxSecondsWithoutCounter`), else `TIME_TO_LIVE_TOO_LONG`.
  - Sliding window of 32; a reused counter → `INVALID_TOKEN_OR_COUNTER`.

### 4.3 Request metadata M [code: peer.go `extractMetadata`, metadata.go; KAT]

**TLV format.** Each item is `tag (1 byte) || length (1 byte) || value`.
- Values are at most 255 bytes (`ErrMetadataFieldTooLong`).
- Integers are 4-byte big-endian.
- Tags must be ascending; Go `Add` rejects `tag < last`.
- A nil value writes nothing.
- The list ends with `0xFF`.

Doc examples:
- `TLV(VIN:"abc") = 0203616263`
- `TLV(COUNTER:100) = 050400000064`
- `{COUNTER:100, VIN:"abc"} → 0203616263050400000064FF`

| # | Tag | Value |
|---|---|---|
| 1 | `00` TAG_SIGNATURE_TYPE | 1 byte: `08` HMAC_PERSONALIZED, `0a` AES_GCM_DETACHED, or `05` AES_GCM_PERSONALIZED |
| 2 | `01` TAG_DOMAIN | 1 byte: `02` or `03` |
| 3 | `02` TAG_PERSONALIZATION | VIN, 17 ASCII bytes (`11` length) |
| 4 | `03` TAG_EPOCH | 16 bytes. **Included even for detached**, whose proto has no epoch field. |
| 5 | `04` TAG_EXPIRES_AT | u32 BE |
| 6 | `05` TAG_COUNTER | u32 BE |
| 7 | `07` TAG_FLAGS | u32 BE, **only if flags > 0**. For us it is always `00000002`. Source comment: "For backwards compatibility, message flags are only explicitly added to the metadata hash if at least one of them is set." |
| 8 | `0a` TAG_COMMAND_PREFIX | prefix (detached only), added after `extractMetadata` |
| — | `FF` | end |

Tag enum values not used above: `06` CHALLENGE (session info only), `08` REQUEST_HASH and `09` FAULT (responses only).

### 4.4 Choosing the method [TeslaLink, from doc + code]

- **Go's Fleet API behaviour.** The inet connector's `PreferredAuthMethod()` returns `connector.AuthMethodHMAC`, and `AuthorizeHMAC` upgrades to detached when `supportsDetached` is set.
- **The doc** says HMAC "should only be used with Fleet API when the vehicle or domain does not support detached AES-GCM". Detached messages "have the command type as plaintext but encrypt the command parameters", "allowing Fleet API to enforce the OAuth scopes granted by the vehicle's owner". HMAC messages are "authenticated plaintext".
- **Rule:**
  - Use **detached** when the domain's `supportsDetached` is set **and** `split(P, depth)` succeeds. Depth is 2 for Infotainment and 1 for VCSEC.
  - Otherwise use **HMAC_PERSONALIZED**.
  - This is a deliberate deviation for the non-splittable case (VCSEC `10 01` / `10 00`). Go returns an error and loops until timeout there; TeslaLink falls back to HMAC. Per the doc, VCSEC doesn't advertise detached today.
- **AES_GCM_PERSONALIZED (type 5)** is the BLE method. It isn't needed for Fleet API, but its doc vector tests the GCM and metadata code.

### 4.5 HMAC_PERSONALIZED (type 8) [code: signer.go `AuthorizeHMAC`, peer.go `hmacTag`]

```
M   = TLVs (type 08, domain, VIN, epoch, expires, counter, flags) || FF
tag = HMAC-SHA256(K', M || P)          // 32 bytes; HMAC runs directly over the TLV stream (no inner SHA-256)
```

- Field 10 = P, in plaintext.
- `signature_data.HMAC_Personalized_data` (8) = `HMAC_Personalized_Signature_Data{ epoch(1) = 16 B, counter(2) = uint32, expires_at(3) = fixed32 LE, tag(4) = 32 B }`.
- RequestID (keep it for the response):
  - VCSEC: `08 || tag[0:16]`, 17 bytes.
  - Infotainment: `08 || tag`, 33 bytes. Go: `if message.GetToDestination().GetDomain() == universal.Domain_DOMAIN_VEHICLE_SECURITY { tag = tag[:16] }`.

### 4.6 AES_GCM_DETACHED (type 10) [code: signer.go `EncryptDetach`/`addDetachedAuthentication`; doc]

1. **`split(P, depth)`.** At each level:
   - Read the varint key. The wire type **must be 2** (bytes); otherwise Go returns `errCodeDecoding "invalid protobuf command type"`.
   - Read the length varint. Key + length + payload must cover the remaining bytes **exactly**: no trailing data, and no empty level.
   - Record the field number and descend into the payload.
2. **Prefix and inner payload.** `prefix = marshalNestedMessage(fieldNumbers, nil)`: for i from last to first, `buf = key(field_i, 2) || varint(len(buf)) || buf`, starting from an empty buffer. `inner` = the innermost bytes, which may be empty.
3. **Metadata.** `M` = the TLVs with type `0a`, then `0a <len> prefix`, then `FF`. `AAD = SHA256(M)`.
4. **Encrypt.** `nonce` = 12 random bytes. `ciphertext || tag(16) = AES-128-GCM(K, nonce, inner, AAD)`.
5. **Fill in:**
   - Field 10 = ciphertext, the same length as `inner`.
   - `signature_data.AES_GCM_Detached_data` (10) = `AES_GCM_Detached_Signature_Data{ nonce(1), counter(2), expires_at(3) fixed32 LE, tag(4) = 16 B, prefix(5) }`. It has no epoch field.
6. **RequestID** = `0a || tag`, 17 bytes.

The vehicle "reconstructs `P` by inserting the payload into the innermost field of the prefix" [doc].

### 4.7 AES_GCM_PERSONALIZED (type 5, BLE; optional) [code: `encryptWithCounter`]

- `AAD = SHA256(M)`, with type byte `05`.
- Field 10 = AES-128-GCM ciphertext of P.
- `AES_GCM_Personalized_data` (5) = `{ epoch(1), nonce(2) = 12 B, counter(3), expires_at(4) fixed32, tag(5) = 16 B }`.
- RequestID = `05 || tag`.

### 4.8 Sketch

```ts
function meta(items: [number, Uint8Array | undefined][]): Buffer {   // items pre-sorted by tag
  const out: Buffer[] = []; let last = -1;
  for (const [t, v] of items) { if (t < last) throw new Error("out of order"); if (v === undefined) continue;
    if (v.length > 255) throw new Error("too long"); last = t; out.push(Buffer.from([t, v.length]), Buffer.from(v)); }
  return Buffer.concat([...out, Buffer.from([0xff])]);
}
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
// HMAC:  const M = meta([[0,[8]],[1,[D]],[2,vin],[3,epoch],[4,u32(exp)],[5,u32(ctr)],[7,u32(2)]]);
//        const tag = crypto.createHmac("sha256", Kp).update(M).update(P).digest();
// GCM:   crypto.createCipheriv("aes-128-gcm", K, nonce, { authTagLength: 16 }).setAAD(sha256(M)) …
```

---

## 5. Responses

Process each reply in this order. It mirrors Go `dispatcher.process`, then `Vehicle.trySend`, then the domain unmarshal.

1. **Decode.** HTTP 200 → JSON `{"response": "<base64>"}` → `RoutableMessage`. If parsing fails, treat the result as **possibly succeeded**; Go returns `CommandError{PossibleSuccess: true}`.
2. **Sanity checks**, as in §3.2.2:
   - `from_destination.domain == D`.
   - `to_destination.routing_address` equals ours.
   - `request_uuid` is empty or equals our uuid. For VCSEC it is "typically not populated".
   - Go drops a mismatched reply and then times out, so treat a mismatch as **unverified**.
3. **Session resync.** If `session_info` (15) **and** `session_info_tag` are present and the reply arrived within 10 s:
   - verify as in §3.2.7, with challenge = `response.request_uuid`, omitted if empty;
   - apply the update rule in §3.3.
   - Go does this **before** evaluating the error. Untagged session info is ignored.
4. **Decrypt** when `signature_data(13).AES_GCM_Response_data(9)` is present. It is `AES_GCM_Response_Signature_Data{ nonce(1), counter(2) uint32, tag(3) }`.
   - The nonce must be 12 bytes; otherwise it is an `IV_INCORRECT_LENGTH` error.
   - Response metadata, in this exact order (all items unconditional):

     ```
     Mr = 00 01 09                                  TAG_SIGNATURE_TYPE = AES_GCM_RESPONSE (9)
       || 01 01 <response.from_destination.domain>  TAG_DOMAIN (the RESPONSE's from domain)
       || 02 11 <VIN>                               TAG_PERSONALIZATION
       || 05 04 <AES_GCM_Response_data.counter BE>  TAG_COUNTER
       || 07 04 <response.flags BE>                 TAG_FLAGS — the RESPONSE's own flags(52), ALWAYS present even when 0
       || 08 <len> <RequestID of our request>       TAG_REQUEST_HASH (§4.5/4.6; 17 or 33 bytes)
       || 09 04 <signedMessageStatus.signed_message_fault BE>   TAG_FAULT, ALWAYS present even when 0
       || FF
     AAD = SHA256(Mr)                 // code; the doc prose ("serializing") is wrong — following it fails decryption
     plaintext = AES-128-GCM-Open(K, nonce, ciphertext = field 10, tag, AAD)
     ```

   - **Decryption failure:** reject the reply. Go drops it and the client times out, so report "couldn't verify the result".
   - **Replay protection:** Go keeps a per-request sliding window (32), accepts the first counter unconditionally, and returns `ErrReplayedResponse` on a repeat. Fleet API gives one reply per POST, so a single reply always passes.
   - **No `AES_GCM_Response_data`:** Go accepts the plaintext payload. Older firmware ignores the flag; per the doc, "vehicles running supported firmware (2024.38+) will encrypt the payload". `[TeslaLink]` Accept it and log it.
5. **Envelope status.** Go `protocol.GetError`, verbatim logic:
   - `signed_message_fault != 0`:
     - `UNKNOWN_KEY_ID` → `ErrKeyNotPaired`.
     - Anything else → `RoutableMessageError(fault)` → §6.
   - `session_info` present → decode it:
     - status 1 → `ErrKeyNotPaired`;
     - status other than 0 or 1 → `ErrUnknown`;
     - unparseable → `ErrBadResponse`.
   - `operation_status`:
     - 0 OK → continue.
     - 1 WAIT → `ErrBusy`, which is retriable.
     - 2 ERROR with no fault → **nil, so continue**.
     - Other → `ErrUnknown`.
6. **Domain payload** (the plaintext of field 10).
   - **VCSEC.** Decode `VCSEC.FromVCSECMessage`. Go `unmarshalVCSECResponse`:
     - No payload → `FromVCSECMessage{}`, which is **success**.
     - Unmarshal failure → possibly succeeded.
     - `nominalError` (46) present → **failure**, not retried. The reason is `Errors.NominalError.genericError(1)`:

       | Value | Name (prefix `GENERICERROR_`) |
       |---|---|
       | 0 | NONE |
       | 1 | UNKNOWN |
       | 2 | CLOSURES_OPEN |
       | 3 | ALREADY_ON |
       | 4 | DISABLED_FOR_USER_COMMAND |
       | 5 | VEHICLE_NOT_IN_PARK |
       | 6 | UNAUTHORIZED |
       | 7 | NOT_ALLOWED_OVER_TRANSPORT |

     - `commandStatus` (4) present:
       - `operationStatus` WAIT (1) → `ErrBusy`, retry.
       - ERROR (2): a `whitelistOperationStatus` code ≠ NONE → `KeychainError`; otherwise, if `signedMessageStatus` is nil → `ErrUnknown`.
     - **Terminal test:** for both RKE and closure actions, `done = fromVCSEC.GetCommandStatus() == nil`.
     - Doc: "an empty message indicates success and FromVCSECMessage.nominalError indicates an error". For OPERATIONSTATUS_ERROR, "New clients should discard the message and wait for a more specific error code". "VCSEC emits up to three responses to a given request", and "Clients that use Fleet API only receive the final response."
     - `[TeslaLink]` A reply that still carries a `commandStatus` (OK, or ERROR with `signedMessageStatus`) is reported as **unverified**. Go would wait for another reply and finally return `CommandError{PossibleSuccess: true, PossibleTemporary: true}`.
   - **Infotainment.** Decode `CarServer.Response`:
     - `actionStatus(1).result(1) == 1` (CarServer `OPERATIONSTATUS_ERROR` is **1**) → failure `"car could not execute command: " + result_reason(2).plain_text(1)`, or `"unspecified error"` if empty. Not retried.
     - Anything else, including a missing `actionStatus` or an empty payload, → **success**.
     - Unmarshal failure → possibly succeeded.

**There are three different `OperationStatus_E` enums:**

| Enum | OK | WAIT | ERROR |
|---|---|---|---|
| UniversalMessage | 0 | 1 | 2 |
| VCSEC | 0 | 1 | 2 |
| CarServer | 0 | — | **1** |

**Error classes.** Go `ShouldRetry` returns false for nil, false if `MayHaveSucceeded()`, and true if `Temporary()`.

| Error | MayHaveSucceeded | Temporary | Message |
|---|---|---|---|
| `ErrBusy` | no | yes | "vehicle busy or finishing wake-up" |
| `ErrKeyNotPaired` | no | no | "vehicle rejected request: your public key has not been paired with the vehicle" |
| `ErrUnknown` | no | no | |
| `NominalError` / `KeychainError` | no | no | |
| `RoutableMessageError` | yes only for NONE and RESPONSE_MTU_EXCEEDED | per §6 | |
| No reply before the deadline | yes | yes | |

---

## 6. Faults and recovery

`MessageFault_E` [code: universal_message.proto; every name has the `MESSAGEFAULT_ERROR_` prefix].
- "Go retriable" is `retriableErrors`; `error_test.go` asserts exactly this set.
- Go retry means resend after `RetryInterval()` = 1 s until the context ends. Every resend is a **new message**: new uuid, routing address, counter, nonce and expiry.
- `[TeslaLink]` Cap attempts at 3, within the command's deadline (§7.4).

| # | Name | Go retriable | TeslaLink action |
|---|---|---|---|
| 0 | NONE | — (MayHaveSucceeded) | Not a fault; continue with the operation status. |
| 1 | BUSY | yes | Wait 1 s, resend. |
| 2 | TIMEOUT | yes | **TeslaLink (stricter than Go): "may have run", never resent** — a part of the car didn't answer in time and may have acted. Handshakes are still retried. |
| 3 | UNKNOWN_KEY_ID | no → `ErrKeyNotPaired` | Report "Key not paired": link the owner to `https://tesla.com/_ak/<your_domain_name>`. Do not retry. |
| 4 | INACTIVE_KEY | no | Report. |
| 5 | INVALID_SIGNATURE | yes | Apply verified piggybacked session info and resend. **If none, or it fails to verify, re-handshake first** `[TeslaLink]`; Go would resend with the stale session. Proto comment: "Use included session info to update session and try again". |
| 6 | INVALID_TOKEN_OR_COUNTER | yes | Same as 5. Same proto comment. |
| 7 | INSUFFICIENT_PRIVILEGES | no | Report. Roles in `keys.proto`: Vehicle Monitor can't send state-changing commands; Charging Manager can send charging commands only. |
| 8 | INVALID_DOMAINS | no | Report (bug). |
| 9 | INVALID_COMMAND | no | Report. |
| 10 | DECODING | no | Report (bug). |
| 11 | INTERNAL | yes | Wait 1 s, resend — **except toggling commands (trunk/frunk, honk, flash), which end as "may have run"** (TeslaLink). |
| 12 | WRONG_PERSONALIZATION | no | Report (VIN mismatch, bug). |
| 13 | BAD_PARAMETER | no | Report. |
| 14 | KEYCHAIN_IS_FULL | no | Report. |
| 15 | INCORRECT_EPOCH | yes | Same as 5. Same proto comment. |
| 16 | IV_INCORRECT_LENGTH | no | Report (bug). |
| 17 | TIME_EXPIRED | yes | Same as 5 (clock resync). Proto comment: "…determine if clocks have desynchronized". |
| 18 | NOT_PROVISIONED_WITH_IDENTITY | no | Report. |
| 19 | COULD_NOT_HASH_METADATA | no | Report (bug). |
| 20 | TIME_TO_LIVE_TOO_LONG | yes | Same as 5. |
| 21 | REMOTE_ACCESS_DISABLED | no | Report. Meaning not stated beyond the name. |
| 22 | REMOTE_SERVICE_ACCESS_DISABLED | no | Report. |
| 23 | COMMAND_REQUIRES_ACCOUNT_CREDENTIALS | no | Report. |
| 24 | REQUEST_MTU_EXCEEDED | no | Report. |
| 25 | RESPONSE_MTU_EXCEEDED | no; **MayHaveSucceeded** | Report "may have run". Never retry. |
| 26 | REPEATED_COUNTER | no | Apply piggybacked session info if present. Report; don't auto-retry (mirrors Go). |
| 27 | INVALID_KEY_HANDLE | no | Report (bug; we never send handles). |
| 28 | REQUIRES_RESPONSE_ENCRYPTION | no | Report (bug: flags must include 2). |

**Session info in error replies.** The vehicle piggybacks session info on sync faults. The reference verifier signs it with **the failing command's uuid** as the challenge (`v.signatureError(…, message.GetUuid())`), so keep each request's uuid.

**Not paired.** This appears as fault 3, or as `SessionInfo.status = 1` on the handshake. The Go proxy maps it to HTTP 412.

---

## 7. Fleet API transport

### 7.1 Signed command [code: inet.go]

- **Request.** `POST https://{host}/api/1/vehicles/{VIN}/signed_command`. Use the **17-character VIN**, not the Fleet API id; the proxy says "expected 17-character VIN in path".
  - `host`: use the existing `FLEET_API_BASE[region]`. Go derives it from the JWT `aud`, defaulting to `fleet-api.prd.na.vn.cloud.tesla.com`.
- **Headers:**
  - `User-Agent`
  - `Content-type: application/json`
  - `Authorization: Bearer <token>`
  - `Accept: */*`
- **Body:** `{"routable_message": "<base64 RoutableMessage>"}`. **Reply:** `{"response": "<base64 RoutableMessage>"}`.
  - Base64 is standard with padding. That is Go's `[]byte` JSON default; the encoding is inferred, not stated.
- **Response size.** Reject bodies over `MaxResponseLength = 100000` bytes (Go: "response exceeds maximum length", possibly succeeded and temporary).
- **Meaning of 200.** Doc: "a 200 HTTP code does not indicate the vehicle successfully executed a command, just that the server received a response". Messages "may be dropped or arrive out of order".

### 7.2 HTTP status handling

Go `SendFleetAPICommand` plus `HTTPError`:
- `MayHaveSucceeded` = not 4xx and `Code != 503`.
- `Temporary` = 503, 504, 408 or 421.

| Status | Go result | TeslaLink action |
|---|---|---|
| 200 | body | §5 |
| 401 | raw `HTTPError` | `[TeslaLink]` Refresh the token and retry once, the same pattern as `api/vehicles/wake.ts`. |
| 403 | raw `HTTPError` | Report. Which scope each command needs is **not stated** in the repo. The app already requests `vehicle_cmds` and `vehicle_charging_cmds`. |
| 408, body contains `vehicle is offline` | `ErrVehicleNotAwake`, not retried | Car asleep → §7.3. |
| 408, other body | temporary → retried every 1 s | **TeslaLink (stricter than Go): "may have run" for a command, never resent** — Tesla's server timed out waiting for the car, which may have received it. Handshakes retry. |
| 421 | temporary; switches `serverURL` when the body matches ``use base URL: https://([-a-z0-9.]*)`` and the domain is valid | Switch host, retry. Example body: `{"response": null, "error": "user out of region, use base URL: https://fleet-api.prd.na.vn.cloud.tesla.com, see https://...", "error_description": ""}` |
| 422 | `ErrProtocolNotSupported`. Source comment: "422 on commands endpoint means protocol is not supported (fallback to regular commands)" | Report "this car doesn't support signed commands". README: "Pre-2021 Model S and X vehicles do not support this new protocol." |
| 429 | raw `HTTPError` | Report the rate limit. |
| 500, 502, 504 | MayHaveSucceeded → **not retried** | Report "result unknown". Never auto-retry. |
| 503 | `ErrVehicleNotAwake`, not retried | Car asleep → §7.3. |
| Network error from `client.Do` | Go: `PossibleSuccess: false`, temporary → retried | `[TeslaLink]` Retry only if no response bytes arrived and it isn't a timeout. Treat a timeout as **may have succeeded**. |

### 7.3 Wake

- **Request.** `POST https://{host}/api/1/vehicles/{VIN}/wake_up`. The body is the JSON literal `null` (`json.Marshal(nil)`), with the same headers.
- **Reply.** `{"response": {"state": "..."}}`. Success is `state == "online"`.
- **Go loop.** It retries every **10 s** only on temporary errors. A 200 with a state other than online returns after the **first** call, so Go does **not** poll until online.
- **Signed command or REST.** Over Fleet API, wake is REST, not a signed command. `RKE_ACTION_WAKE_VEHICLE = 30` (payload `10 1e`) is used only on non-Fleet connectors (BLE).
- **[TeslaLink] flow:**
  1. If a handshake or command returns asleep (408-offline or 503), ask, or auto-wake through the existing `api/vehicles/wake.ts`.
  2. Poll until online, for example by calling `wake_up` again and reading `state`, for up to about 30 s.
  3. Then handshake.
  - The Go proxy never wakes automatically.

### 7.4 Timeouts and retries

**Go values:**

| Setting | Value |
|---|---|
| `RetryInterval()` | 1 s |
| `MaxLatency` | 10 s (session info older than this is discarded) |
| HTTP client timeout | none (the context is the only limit) |
| Proxy `DefaultTimeout` | 10 s per command |
| CLI `command-timeout` | 5 s |
| CLI `connect-timeout` | 20 s |
| Session-info resend (`tryStartSession`) | after 1 s with no reply |

**[TeslaLink]:**
- Use `AbortSignal.timeout(10_000)` per POST.
- Give each command an overall deadline of about 20 s covering handshake, retries and reply. Set the Vercel `maxDuration` to cover it.
- Message lifetime is `min(remaining, 10 s)`.

---

## 8. Commands table

**How to read the table:**
- "Payload" is the field-10 plaintext P. These bytes were derived from the verified field numbers and re-checked in the script.
- "Detached split" is used only when the domain advertises detached support.
- **Success:**
  - VCSEC (2): §5.6 VCSEC: an empty or no payload is success.
  - Infotainment (3): §5.6 Infotainment: success unless `actionStatus.result == 1`, in which case the reason is `plain_text`.

| Wanted | Domain | Go method [file] | Message | Payload P (hex) | Detached split (prefix / inner) |
|---|---|---|---|---|---|
| Lock | 2 | `Lock` → `executeRKEAction(RKE_ACTION_LOCK)` [security.go] | `VCSEC.UnsignedMessage{ RKEAction(2) = RKE_ACTION_LOCK(1) }` | `1001` | not splittable (varint) → **HMAC** |
| Unlock | 2 | `Unlock` → `RKE_ACTION_UNLOCK` | `UnsignedMessage{ RKEAction(2) = 0 }`. Must be emitted (oneof). | `1000` | not splittable → **HMAC** |
| Open/actuate rear trunk | 2 | `OpenTrunk` = `ActuateTrunk` → `executeClosureAction(CLOSURE_MOVE_TYPE_MOVE, ClosureTrunk)` [actions.go] | `UnsignedMessage{ closureMoveRequest(4) = ClosureMoveRequest{ rearTrunk(5) = MOVE(1) } }` | `22022801` | `2200` / `2801` |
| Close rear trunk | 2 | `CloseTrunk` → `CLOSURE_MOVE_TYPE_CLOSE`. Doc comment: "CloseTrunk is not available on all vehicle types." | `closureMoveRequest{ rearTrunk(5) = CLOSE(4) }` | `22022804` | `2200` / `2804` |
| Open frunk | 2 | `OpenFrunk` → `MOVE`, `ClosureFrunk` | `closureMoveRequest{ frontTrunk(6) = MOVE(1) }` | `22023001` | `2200` / `3001` |
| **Close frunk** | — | **Not supported.** Source: "OpenFrunk opens the frunk. There is no remote way to close the frunk!" | — | — | — |
| Climate on | 3 | `ClimateOn` [climate.go] | `CarServer.Action{ vehicleAction(2) = VehicleAction{ hvacAutoAction(10) = { power_on(1) = true } } }`; `manual_override` not set | `120452020801` | `12025200` / `0801` |
| Climate off | 3 | `ClimateOff` | `hvacAutoAction(10) = { power_on = false }` (empty message) | `12025200` | `12025200` / *(empty)* |
| Set cabin temperature | 3 | `ChangeClimateTemp(ctx, driverCelsius, passengerCelsius float32)` | `hvacTemperatureAdjustmentAction(14) = { level(5) = Temperature{ TEMP_MAX(3) = Void{} }, driver_temp_celsius(6) = float, passenger_temp_celsius(7) = float }` | 21.0 °C both: `1210720e2a021a00350000a8413d0000a841` | `12027200` / `2a021a00350000a8413d0000a841` |
| Start charging | 3 | `ChargeStart` [charge.go] | `chargingStartStopAction(6) = { start(2) = Void{} }` | `120432021200` | `12023200` / `1200` |
| Stop charging | 3 | `ChargeStop` | `chargingStartStopAction(6) = { stop(5) = Void{} }` | `120432022a00` | `12023200` / `2a00` |
| Set charge limit | 3 | `ChangeChargeLimit(ctx, int32)`; no range check in the SDK | `chargingSetLimitAction(5) = { percent(1) = int32 }` | 80 %: `12042a020850` | `12022a00` / `0850` |
| Open charge port | 3 | `ChargePortOpen` [actions.go] = `OpenChargePort` [charge.go] | `chargePortDoorOpen(62) = {}`. The SDK does **not** use `VCSEC.ClosureMoveRequest.chargePort(7)`. | `1203f20300` | `1203f20300` / *(empty)* |
| Close charge port | 3 | `ChargePortClose` = `CloseChargePort` | `chargePortDoorClose(61) = {}` | `1203ea0300` | `1203ea0300` / *(empty)* |
| Sentry on | 3 | `SetSentryMode(ctx, true)` [security.go] | `vehicleControlSetSentryModeAction(30) = { on(1) = true }` | `1205f201020801` | `1203f20100` / `0801` |
| Sentry off | 3 | `SetSentryMode(ctx, false)` | `vehicleControlSetSentryModeAction(30) = {}` | `1203f20100` | `1203f20100` / *(empty)* |
| Flash lights | 3 | `FlashLights` | `vehicleControlFlashLightsAction(26) = {}` | `1203d20100` | `1203d20100` / *(empty)* |
| Honk | 3 | `HonkHorn` | `vehicleControlHonkHornAction(27) = {}` | `1203da0100` | `1203da0100` / *(empty)* |
| Vent windows | 3 | `VentWindows` | `vehicleControlWindowAction(34) = { vent(3) = Void{} }`. `reserved 1; // Location not required for vehicles that support this protocol.` | `12059202021a00` | `1203920200` / `1a00` |
| Close windows | 3 | `CloseWindows` | `vehicleControlWindowAction(34) = { close(4) = Void{} }` | `120592020222 00` → `12059202022200` | `1203920200` / `2200` |
| Wake up | REST | `Wakeup` → `oapi.Wakeup` | `POST …/wake_up`, not signed | — | — |
| Remote start | **excluded** | — | Never build `RKE_ACTION_REMOTE_DRIVE = 20`. | — | — |

**Notes on the table:**
- **Units.** Temperatures are Celsius `float32` (LE on the wire). The CLI converts Fahrenheit with `(degrees - 32.0) * 5.0 / 9.0` and sends the same value for both sides. Valid temperature and charge-limit ranges are **not stated**.
- **Proxy REST names, for reference:** `door_lock`, `door_unlock`, `actuate_trunk` (`which_trunk` = `rear` or `front`), `auto_conditioning_start` / `auto_conditioning_stop`, `set_temps`, `charge_start` / `charge_stop`, `set_charge_limit`, `charge_port_door_open` / `charge_port_door_close`, `set_sentry_mode`, `flash_lights`, `honk_horn`, `window_control` (`command` = `vent` or `close`), `wake_up`.
- **Pairing check.** `Ping` (`VehicleAction.ping(46)`, `PingId: 1`) works as a pairing check: payload `1205f202020801` [derived].

---

## 9. Test vectors

Each vector below matched Tesla's expected value in the research scripts and is checked by the tests.
- **Byte-compare:** metadata, HMAC/GCM inputs and outputs, and inner payloads.
- **Decode and compare field by field:** RoutableMessage envelopes marked [derived], because field order is not part of the signature.

### 9.1 Keys [doc: protocol.md] → tests PEM loading (§2.1), public encoding (§2.2) and ECDH (§2.3)

**Vehicle key:**

| Value | Hex |
|---|---|
| `v` | `344EE5B466A7CF1EEB12B6F50331DB2E5EC5834EF5F4BEFCFD8CBE55C2528D70` |
| `V` | `04C7A1F47138486AA4729971494878D33B1A24E39571F748A6E16C5955B3D877D3A6AAA0E955166474AF5D32C410F439A2234137AD1BB085FD4E8813C958F11D97` |

The doc's PEM for this key is left out here (it's a private key, if only a published test one): build it from the scalar above. Its SEC1 DER's SHA-256 is checked in `web/api/_lib/vcp/keys.test.ts`.

**Client key:**

| Value | Hex |
|---|---|
| `c` | `2538CDC29A97C19C1E99A637D6CF4F8C970C118B56EDE1E6323E6D162C4B30DB` |
| `C` | `04B2B6BC68C2DA0665CE656815594996C62394EDD8BEA905FE781A754FE6A845A714330902F225E9269D466E05B349981FDA9D85CC23C6FB444AA73B629105DC6E` |

The doc's PEM for this key is left out here (it's a private key, if only a published test one): build it from the scalar above. Its SEC1 DER's SHA-256 is checked in `web/api/_lib/vcp/keys.test.ts`.

**Checks:**
- A key built from `v` (or `c`) has the public point `V` (or `C`), and its SPKI DER's last 65 bytes equal `V` (or `C`).
- `Sx` [derived] = ECDH(c, V) = ECDH(v, C) = `6b9a2844b300e6a85e4474f70b31b23de2d8f7d3e594784cdfe8318031442f8b`. It agrees via `createECDH` and via `crypto.diffieHellman`.
- `K` = `1b2fce19967b79db696f909cff89ea9a`

### 9.2 Handshake [doc] → tests §3.2.7

| Item | Value |
|---|---|
| VIN | `5YJ30123456789ABC` |
| routing address | `2c907bd76c640d360b3027dc7404efde` |
| request uuid = challenge | `1588d5a30eabc6f8fc9a951b11f6fd11` |
| `SESSION_INFO_KEY` | `fceb679ee7bca756fcd441bf238bf2f338629b41d9eb9c67be1b32c9672ce300` |
| `M_si` | `000106021135594a333031323334353637383941424306101588d5a30eabc6f8fc9a951b11f6fd11ff` |
| `session_info` | `0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a0000` |
| Decoded | counter = 6; publicKey = V; epoch = `4c463f9cc0d3d26906e982ed224adde6`; clock_time = 2650 (`25 5a0a0000`, fixed32 LE); status and flags absent (0) |
| `session_info_tag` | `996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea002` |

Derived reply envelope (decode test):

```
321212102c907bd76c640d360b3027dc7404efde3a0208036a2432220a20996c1fe38331be138f8039c194b14db2198846ed7d8251e6749284d7b32ea0027a5c0806124104c7a1f47138486aa4729971494878d33b1a24e39571f748a6e16c5955b3d877d3a6aaa0e955166474af5d32c410f439a2234137ad1bb085fd4e8813c958f11d971a104c463f9cc0d3d26906e982ed224adde6255a0a00009203101588d5a30eabc6f8fc9a951b11f6fd11
```

The derived request is in §3.1.

### 9.3 AES-GCM personalized "Turn HVAC on" [code: protocol_doc_test.go + doc] → tests the metadata serializer (§4.3) and GCM (§4.7)

**Inputs:** VIN as above; domain 3; type 5; epoch as above; expires_at 2655; counter 7; flags 2; P = `120452020801`; nonce `dbf79447fa156674dae1caed`.

| Item | Value |
|---|---|
| `docMetadata` M | `000105010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff` |
| `SHA256(M)` [derived] | `54785b6878a51a70acaf240199f92f482962a73a8c3170bfd2a94b1715d127b9` |
| ciphertext | `38038e8c0f2e` |
| tag | `c228e0ff64991481db3a7bbc133696c5` |
| doc routing address | `2c907bd76c640d360b3027dc7404efde` |
| doc uuid | `58406580528b6a5301391800b4fe9b99` |

Derived envelope:

```
320208033a1212102c907bd76c640d360b3027dc7404efde520638038e8c0f2e6a80010a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e2a390a104c463f9cc0d3d26906e982ed224adde6120cdbf79447fa156674dae1caed1807255f0a00002a10c228e0ff64991481db3a7bbc133696c59a031058406580528b6a5301391800b4fe9b99a00302
```

### 9.4 Derived, same session (not in the source; Go construction) → tests HMAC (§4.5), detached (§4.6) and response (§5)

**K'** = `6d3a14d0b6d762e4f076739e2cf6edd291d2e56e3f25bc6a2af5cb26dc753b14`

**HMAC, Infotainment, P = `120452020801`:**

| Item | Value |
|---|---|
| M | `000108010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff` |
| tag | `f3c24554a00e42160e6acef6dd4f1c8ef9c30ed6391ec818d75663bee00a47f0` |
| RequestID | `08` + the full tag (33 bytes) |

Envelope:

```
320208033a1212102c907bd76c640d360b3027dc7404efde52061204520208016a82010a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e423b0a104c463f9cc0d3d26906e982ed224adde610071d5f0a00002220f3c24554a00e42160e6acef6dd4f1c8ef9c30ed6391ec818d75663bee00a47f09a031058406580528b6a5301391800b4fe9b99a00302
```

**HMAC, domain 2, P = `120452020801`:**
- tag `43b70f74ceca1cd1e8c0ee1ab134028f8498ec3db3169aaee2c3402f4f4e1d6d`
- RequestID `0843b70f74ceca1cd1e8c0ee1ab134028f` (truncated to 16 tag bytes)

**HMAC, VCSEC lock (domain 2, P = `1001`):**

| Item | Value |
|---|---|
| M | `000108010102021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f050400000007070400000002ff` |
| tag | `973e5c92ebf2aef03be284a58d991df9ffdefd62b4fd3695084b4568d027ba29` |
| RequestID | `08973e5c92ebf2aef03be284a58d991df9` |

Envelope:

```
320208023a1212102c907bd76c640d360b3027dc7404efde520210016a82010a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e423b0a104c463f9cc0d3d26906e982ed224adde610071d5f0a00002220973e5c92ebf2aef03be284a58d991df9ffdefd62b4fd3695084b4568d027ba299a031058406580528b6a5301391800b4fe9b99a00302
```

**Detached, Infotainment, nonce = the doc nonce.** The prefix and inner payload come from the doc ([doc]: P = `120452020801` gives payload `0801` and prefix `12025200`).

| Item | Value |
|---|---|
| prefix | `12025200` |
| inner | `0801` |
| M | `00010a010103021135594a333031323334353637383941424303104c463f9cc0d3d26906e982ed224adde6040400000a5f0504000000070704000000020a0412025200ff` |
| ciphertext | `2206` |
| tag | `31eadeb53dcae49f1b46daff5eec1aa5` |

Envelope:

```
320208033a1212102c907bd76c640d360b3027dc7404efde520222066a740a430a4104b2b6bc68c2da0665ce656815594996c62394edd8bea905fe781a754fe6a845a714330902f225e9269d466e05b349981fda9d85cc23c6fb444aa73b629105dc6e522d0a0cdbf79447fa156674dae1caed10071d5f0a0000221031eadeb53dcae49f1b46daff5eec1aa52a04120252009a031058406580528b6a5301391800b4fe9b99a00302
```

**Response to the GCM request in §9.3.** Inputs: response counter 1, response flags 0, fault 0, request hash `05c228e0ff64991481db3a7bbc133696c5`, nonce = the doc nonce, plaintext `3a00` (arbitrary bytes).

| Item | Value |
|---|---|
| Mr | `000109010103021135594a3330313233343536373839414243050400000001070400000000081105c228e0ff64991481db3a7bbc133696c5090400000000ff` |
| AAD | `6230ce3d195860a8ee8539c5b33fb89cbde8fe14f4c73dc256ab0e6625138a8b` |
| ciphertext | `1007` |
| tag | `0aa00d4b6c1c57d3b67c32db43550cc7` |

Reply envelope:

```
321212102c907bd76c640d360b3027dc7404efde3a020803520210076a244a220a0cdbf79447fa156674dae1caed10011a100aa00d4b6c1c57d3b67c32db43550cc792031058406580528b6a5301391800b4fe9b99
```

### 9.5 Other source tests

**`metadata_test.go` → metadata (§4.3):**
- **TestCheckSum.** Items: `00`=`05`, `01`=`02`, `02`=`"testVIN"`, `03`=`aada928a4f215f55f9e6e45e66b6521e`, `04`=`00000e74`, `05`=`0000053a`. `SHA256(TLVs‖FF)` = `abab04d804499813382efd74a06791ce2de777439603246dfbaa8392ca05868e`.
- **TestHash512CheckSum.** Same items with SHA-512: `df4a60e03fd4f71a83e6b56ccf27ccf390269ba3fccfafd9cb3a0925fc36843866b4326655f1c9d539c7ffc6f331ba693e1c62d237cb6cb5d9e60439f98f2283`.
- **TestOutOfOrder.** DOMAIN, then PERSONALIZATION, then DOMAIN → error.
- **TestValueTooLong.** A 256-byte value → error.

**`ecdh_test.go` TestSharedKey → ECDH (§2.3):**
- private key `5260f8d6113875d86f8ee8fea340df1ffb40c658b5455e8c33d797c53a41afd3`
- peer `0407fb60b65b94e0de4a954c53be10003d9e69918dedfda5f4e9efb9ebd8c5bd672a53991c4068865d5fb44f97f6cecf8398f261dd1d7bc69be676afdc8ffacbcc`
- shared secret `0072d5b815207a04f0c795fba0ba9e8add3f1f57148c51fface22ca15e6fd845`
- K [derived] = `0db468f9045e01c1798c54e52d7f408f`
- Reject cases: the peer key with `pub[1] ^= 1`, and `04` followed by zeros.
- `TestZero`: an all-zero scalar → invalid private key.

**`native_test.go` → public encoding and padding:**
- Scalar `3e20d8f0b0caddd0970ab36342c5dc3f0a3d5677883cb260ed6ceb3aed9320c4` → public key `04c4ff45b968e87469af648ed34c34a934d74a1d76f272d153fc81114ddfecc178f688e62bec19c9b144e9415361fa4fecab5ded4336336b9751c9a78ffa270fae`.
- **TestSharedSecretPadding.** Scalar is all zeros except `[30]=0x01, [31]=0x3f`; peer is the key above. The secret must be 32 bytes with `[0] == 0x00`: [derived] `00b3771a89898317d4fdc951a5e20d075f57bd314cc1c9e611225b8796938dd8`.

**`peer_test.go`:**
- **TestMarshalNestedMessages → prefix builder.** Fields {1, 2, 3000} around `"hello"` → `0a0b1209c2bb010568656c6c6f`.
- **TestRequestID → RequestID.** Tag = bytes 0..18 (19 bytes). VCSEC: id is 17 bytes, `id[0] = 8`, `id[1:] = tag[:16]`. Infotainment: `id[1:]` = all 19 bytes.
- **Scalars.** Verifier `72e9a493ba41e792b104274331105fa6c908c27f15913eecc2f4ec115b281ae0`, signer `4807e29d46425d07df48193249a6241d411ac4007375c75d5d4a22ecf189cdde` → pair K [derived] `628f43c025859c7a5e9789698239ff2c`.

**`window_test.go` TestSlidingWindow → replay window**, if you implement one. Start: counter 100, window `0x21`. Each row is new counter → (counter, window, accepted):

| New counter | Result |
|---|---|
| 101 | (101, `0x43`, true) |
| 103 | (103, `0x10C`, true) |
| 500 | (500, 0, true) |
| 98 | (100, `0x23`, true) |
| 99 | (100, `0x21`, false) |
| 3 | (100, `0x21`, false) |
| 100 | (100, `0x21`, false) |

Go shifts of 64 or more yield 0; use BigInt.

**`verifier_test.go` TestGCMKnown → full GCM decode path** (VCSEC, no flags TLV, counter `0xFFFFFFFF`):

| Item | Value |
|---|---|
| verifier scalar | `9d9c5e86d5a83057965ca94b5faeff116c275d08ca91e839bd2dea59c2229b81` |
| signer public key | `0450444fabe062f6ffc59de654373e1aa84aa4f053f365f3746fbaaa8ad5d5875e8279ba379b4788e9148f5000bd1fe085d18925e8d047239cfa0d9cd23417b714` |
| VIN | `testvin` |
| epoch | `eaabe301b4b4a1243118a40825220115` |
| K [derived] | `f0ac26da59d0e00a40014e4231e79040` |

Encoded message:

```
320208023a0208005259296d587d130d34d74d6d5c628c73c1f8ef99cc4ae1c95b97671474980ccc7946a90a2f7971a5c837b96c9cc1e8075d1aab92bc8557b7fdf2dcf9ddbb90e236246db699788e585e8b0ea84752e0090cc80c4384d27ca6fcdd216a470a061204bb0ca3712a3d0a10eaabe301b4b4a1243118a40825220115120c45d29af664e2ff8fd49218b718ffffffff0f2550c300002a106d846705ba5c143f94257275a2ca701f
```

- Decoded: nonce `45d29af664e2ff8fd49218b7`, counter `0xFFFFFFFF`, expires_at 50000, tag `6d846705ba5c143f94257275a2ca701f`.
- `signer_identity` raw is `1204bb0ca371`, which uses the now-reserved field 2.
- Metadata [derived]: `00010501010202077465737476696e0310eaabe301b4b4a1243118a4082522011504040000c3500504ffffffffff`

Expected plaintext:

```
82014a2a480a430a41044b96809e66821b4553ff2b427a52d50843a2f718fd56f2ad93d46a8b1db74dd6190f20b6b82e85a8eac40e867b9a0cf74f364f03e9946e25ceee9934b19cb603120102ca01090a077465737476696e
```

**`split()` rejections** [from verifier_test.go, as reported]:

| Input | Domain | Reason | TeslaLink |
|---|---|---|---|
| empty | Infotainment | no payload | fall back to HMAC |
| `1200` | Infotainment | "too shallow" | fall back to HMAC |
| `1001` | VCSEC | varint command | fall back to HMAC |
| `0a001001` | VCSEC | trailing data | fall back to HMAC |
| any | Broadcast | unsupported domain | never a target |

**Doc decode example (list-keys).** Hex `320208023a1212100a7962c10d38b61dd2a7722780a4f0969a031005514f57616bcc81a8ce0f9d7b48322952040a020805` decodes to: to domain 2; routing `0a7962c10d38b61dd2a7722780a4f096`; uuid `05514f57616bcc81a8ce0f9d7b483229`; payload `0a020805`.

**Command payloads.** Byte-compare every row of §8. The extra `RKE_ACTION_WAKE_VEHICLE` payload is `101e` (BLE only).

**Not in the source:** no known-answer vectors for HMAC, detached or response decryption. The ones in §9.4 are derived from the Go construction.

---

## 10. Open questions and risks

1. **VCSEC `request_uuid` in session-info replies is not stated.** Go uses the reply's value, and omits the challenge TLV when it is absent. If the HMAC fails, re-handshake rather than guessing other challenges.
2. **Detached on VCSEC.** The doc says only Infotainment supports it; the code supports depth 1. A VCSEC session advertising it would break Go on lock and unlock. TeslaLink falls back to HMAC, which the reference verifier accepts, but real firmware behaviour is not stated.
3. **What MOVE does on the trunk and frunk is not stated.** It may toggle; an "open" sent to an open powered trunk might close it. `CloseTrunk` works on some vehicle types, which ones is not stated. The frunk cannot be closed remotely.
4. **VCSEC replies that still carry `commandStatus` over Fleet API.** Whether success ever looks like this is not stated. TeslaLink reports such replies as unverified.
5. **Which commands work while infotainment sleeps over Fleet API is not stated.** The repo only states it for BLE. Expect 408-offline or 503 and wake first.
6. **OAuth scope per command is not stated.** The app requests `vehicle_cmds` and `vehicle_charging_cmds`. The doc says detached lets Fleet API "enforce the OAuth scopes".
7. **The Fleet API's error when signed commands are required is not stated.** Only 422, meaning "not supported", is handled.
8. **Valid ranges for temperature and charge limit, and "already charging" errors, are not stated.** Show `plain_text` verbatim.
9. **Unencrypted replies are accepted, as in Go.** Firmware before 2024.38 doesn't encrypt them, so the result of an old-firmware command is only as trustworthy as Tesla's server.
10. **HMAC commands are "authenticated plaintext".** Tesla's servers can read their parameters.
11. **Counters on a stateless host.** Correctness depends on the atomic reservation and per-VIN lock in §3.4. A lost reply still spends its counter. Commands that toggle (trunk MOVE, honk, flash) must never be auto-retried after a "may have succeeded" outcome: 5xx, timeout, or `RESPONSE_MTU_EXCEEDED`.
12. **Base64 variant is inferred** as standard with padding, from Go's JSON `[]byte`.
13. **Infotainment RequestID length is not stated in the doc.** The code uses the full tag: 33 bytes for HMAC, 17 for GCM and detached.
14. **The protobuf-es enum and field names, and the TS 7 typecheck of generated code, are unverified.** Confirm them after running `proto:gen`.
15. **Lifetime for Vercel.** The proposed `min(remaining, 10 s)` is a TeslaLink choice. Go uses the context deadline or 5 s.