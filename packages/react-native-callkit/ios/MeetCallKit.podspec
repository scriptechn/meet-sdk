require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'MeetCallKit'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'Script Technical Solutions'
  s.homepage       = 'https://scriptechn.com'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'
  # Deliberately NO WebRTC dependency. The media engine is reached at runtime:
  # NitroWebRTC through `NitroWebRTCSPI` (when importable), else any Chromium
  # `RTCAudioSession` via the Objective-C runtime. See AudioSessionHandoff.swift.
  s.frameworks = 'AVFAudio', 'AVKit', 'CallKit', 'PushKit', 'ReplayKit'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
  }

  s.source_files = '**/*.{h,m,mm,swift}'
  # The broadcast upload extension is compiled into its own target by the
  # config plugin, never into the app module.
  s.exclude_files = 'broadcast/**/*'
end
