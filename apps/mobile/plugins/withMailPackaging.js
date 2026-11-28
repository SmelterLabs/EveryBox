const { withAppBuildGradle } = require('@expo/config-plugins')

const PACKAGING_MARKER = '// everybox-mail-native packaging exclusions'

/**
 * Ensures app-level Android build.gradle excludes duplicate Jakarta/Angus Mail
 * META-INF license/notice files during APK/AAB packaging.
 */
module.exports = function withMailPackaging(config) {
  return withAppBuildGradle(config, (mod) => {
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
}
