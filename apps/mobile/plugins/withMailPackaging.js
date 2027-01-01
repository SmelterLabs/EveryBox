const { withAndroidManifest, withAppBuildGradle } = require('@expo/config-plugins')

const PACKAGING_MARKER = '// everybox-mail-native packaging exclusions'

/**
 * Ensures app-level Android build.gradle excludes duplicate Jakarta/Angus Mail
 * META-INF license/notice files during APK/AAB packaging, and enables cleartext
 * local-network HTTP for LAN/VPN Desktop Companion Bridge and local AI servers.
 */
module.exports = function withMailPackaging(config) {
  config = withAppBuildGradle(config, (mod) => {
    let contents = mod.modResults.contents
    if (contents.includes(PACKAGING_MARKER)) {
      return mod
    }
    const block = `
    ${PACKAGING_MARKER}
    packaging {
        resources {
            excludes += [
                "META-INF/LICENSE.md",
                "META-INF/NOTICE.md",
                "META-INF/LICENSE-notice.md"
            ]
        }
    }
`
    contents = contents.replace(/android\s*\{/, `android {\n${block}`)
    mod.modResults.contents = contents
    return mod
  })

  config = withAndroidManifest(config, (mod) => {
    const app = mod.modResults.manifest.application?.[0]
    if (app && app.$) {
      // Android's network_security_config.xml cannot whitelist arbitrary RFC1918/Tailscale IP
      // literals (192.168.x.x, 10.x.x.x, 100.64.x.x) needed for the LAN Companion Bridge and
      // local-IP AI servers. Keep usesCleartextTraffic="true" here and enforce cleartext-only
      // for loopback/LAN/Tailscale at both the native layer (HttpsGet.kt) and JS layer
      // (mobileAi.ts / companionClient.ts).
      app.$['android:usesCleartextTraffic'] = 'true'
    }
    return mod
  })

  return config
}
