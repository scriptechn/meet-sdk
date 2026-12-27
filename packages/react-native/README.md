# @scriptechn/meet-react-native

Drop-in React Native Meeting UI with pluggable slots, Nitro WebRTC + DeepFilterNet3 noise suppression adapter, and CallKit integration.

## Install

```bash
npm install @scriptechn/meet-react-native
```

## Chat encryption

React Native has no WebCrypto. Install `expo-crypto` and call this once when the app starts, before the first join. Without it chat works, but its messages go without the SDK's message encryption.

```ts
import { getRandomValues } from 'expo-crypto';
import { setupMeetEncryption } from '@scriptechn/meet-react-native/encryption';

setupMeetEncryption({ getRandomValues });
```

## Documentation

See the [Scriptech Meet SDK repository](https://github.com/scriptechn/meet-sdk) and the [Telemedicine Integration Guide](https://github.com/scriptechn/meet-sdk/blob/main/docs/TELEMEDICINE_INTEGRATION_GUIDE.md) for full usage and deployment instructions.

## License

MIT
