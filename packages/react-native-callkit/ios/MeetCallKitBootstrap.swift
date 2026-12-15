import Foundation

/**
 * Native entry points for the host app.
 *
 * `startVoipPushRegistry()` starts PushKit before React Native is constructed
 * on a cold VoIP launch. Expo app-delegate subscribers run from
 * ExpoAppDelegate's implementation, which a generated app commonly calls after
 * it starts the React factory — too late for a terminated-app VoIP wake. The
 * config plugin (with `enableVoipPush: true`) invokes it at the very start of
 * the generated AppDelegate. It is a no-op while VoIP push is disabled.
 */
public enum MeetCallKitBootstrap {
  public static func startVoipPushRegistry() {
    VoipPushCoordinator.shared.start()
  }

  /**
   * Ends a call the server cancelled before this device answered (the native
   * counterpart of JS `endIncomingCall`). For hosts that learn about a
   * cancellation natively — their own socket, a notification service extension —
   * rather than through this module's PushKit handler. Idempotent.
   */
  public static func endIncomingCall(callId: String, reason: String = "remote-ended") {
    CallCommands.shared.endIncoming(callId, reason: reason)
  }

  /// The CallKit UUID this module uses for `callId`: deterministic, so a backend
  /// or a notification extension can compute it without any shared state.
  public static func systemCallUUID(for callId: String) -> UUID {
    CallRegistry.systemId(for: callId)
  }
}
