# Vendored from teslamotors/vehicle-command

These nine `.proto` files and `LICENSE` are unmodified copies from
https://github.com/teslamotors/vehicle-command at commit
`f7be19ab11ff61758f83cf63a468c853d1131051` (2026-11-04), path `pkg/protocol/protobuf/`.
They are licensed under the Apache License 2.0 (see `LICENSE`); the repository has no NOTICE file.

TeslaLink generates TypeScript from them with protobuf-es (`npm run proto:gen`, which needs
`protoc` locally); the generated files in `api/_lib/vcp/gen/` embed these definitions and carry the
same licence. The TypeScript in `api/_lib/vcp/` that ports the protocol logic from the repository's
Go code says so at the top of each file.
