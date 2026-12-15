package com.scriptechn.meet.callkit

import android.content.Context

object MeetCallKitNativeAdapterResolver {
  /** The host adapter named in configuration, else the built-in generic one (unless disabled), else none. */
  fun makeAdapter(context: Context): MeetCallKitNativeAdapter? {
    MeetCallKitConfig.initialize(context)

    val custom = MeetCallKitConfig.nativeAdapterClass?.let { className ->
      runCatching {
        Class.forName(className).getDeclaredConstructor().newInstance() as MeetCallKitNativeAdapter
      }.getOrNull()
    }

    return custom ?: if (MeetCallKitConfig.usesDefaultPayloadAdapter) MeetCallKitDefaultAdapter() else null
  }
}
