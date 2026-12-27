# Changelog

## [0.2.0] - 2026-12-27

- Client actions `media.setAudioOnly` and `media.getProducerLoss`, optional `MediaPlaneDriver.getProducerLoss?()`, server event `lobby.peerLeft`, `ParticipantSnapshot.away`, `recording.automatic`, and the codes `PEER_AWAY` and `RECORDING_AUTOMATIC`.
- `setEnvelopeCrypto()` supplies message encryption on runtimes without WebCrypto; `hasEnvelopeCrypto()` tells whether there is any.
- `ChatReplyPreview.attachmentName`, optional `MediaPlaneDriver.getConsumerActivity?()` and `RecorderEgressDriver.onTrackSilent?()`.

## [0.1.0] - 2026-12-17

- Initial release of `@scriptechn/meet-protocol` with compiled ESM JavaScript and TypeScript declarations (`dist/`).
