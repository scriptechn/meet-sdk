# Adapter implementations are named in AndroidManifest metadata and instantiated
# through Class.forName, so R8 cannot discover them through static references.
-keep class * implements com.scriptechn.meet.callkit.MeetCallKitNativeAdapter { *; }
-keep class com.scriptechn.meet.callkit.MeetCallKitDefaultAdapter { *; }
# Looked up reflectively when screen broadcast is enabled.
-keepclassmembers class com.oney.WebRTCModule.WebRTCModuleOptions { *; }
-dontwarn com.oney.WebRTCModule.**
