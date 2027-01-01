const fs = require('fs')
const path = require('path')
const {
  withAppBuildGradle,
  withDangerousMod,
  withGradleProperties
} = require('@expo/config-plugins')

const SIGNING_MARKER = '// everybox-release-signing'
const PROGUARD_MARKER = '# everybox-release-proguard-rules'

const RELEASE_SIGNING_BLOCK = `        ${SIGNING_MARKER}
        release {
            def resolveReleaseProp = { String propName ->
                def v = findProperty(propName)
                if (v == null || v.toString().trim().isEmpty()) {
                    v = System.getenv(propName)
                }
                return v != null ? v.toString().trim() : ''
            }
            def releaseStoreFile = resolveReleaseProp('EVERYBOX_UPLOAD_STORE_FILE')
            def releaseStorePassword = resolveReleaseProp('EVERYBOX_UPLOAD_STORE_PASSWORD')
            def releaseKeyAlias = resolveReleaseProp('EVERYBOX_UPLOAD_KEY_ALIAS')
            def releaseKeyPassword = resolveReleaseProp('EVERYBOX_UPLOAD_KEY_PASSWORD')
            def resolveKeystoreFile = { String rawPath ->
                if (rawPath.startsWith('~/') || rawPath.startsWith('~\\\\')) {
                    return new File(System.getProperty('user.home'), rawPath.substring(2))
                }
                return file(rawPath)
            }
            def isReleaseTaskRequested = gradle.startParameter.taskNames.any { taskName ->
                taskName.toLowerCase(java.util.Locale.ROOT).contains('release')
            }
            if (isReleaseTaskRequested) {
                def missing = []
                if (!releaseStoreFile) missing << 'EVERYBOX_UPLOAD_STORE_FILE'
                if (!releaseStorePassword) missing << 'EVERYBOX_UPLOAD_STORE_PASSWORD'
                if (!releaseKeyAlias) missing << 'EVERYBOX_UPLOAD_KEY_ALIAS'
                if (!releaseKeyPassword) missing << 'EVERYBOX_UPLOAD_KEY_PASSWORD'
                if (!missing.isEmpty()) {
                    throw new GradleException(
                        "Release signing requires \${missing.join(', ')} via Gradle properties (~/.gradle/gradle.properties) or environment variables."
                    )
                }
                def ksFile = resolveKeystoreFile(releaseStoreFile)
                if (!ksFile.isFile()) {
                    throw new GradleException(
                        "Release keystore file not found for EVERYBOX_UPLOAD_STORE_FILE: \${ksFile.absolutePath}"
                    )
                }
            }
            if (releaseStoreFile && releaseStorePassword && releaseKeyAlias && releaseKeyPassword) {
                storeFile resolveKeystoreFile(releaseStoreFile)
                storePassword releaseStorePassword
                keyAlias releaseKeyAlias
                keyPassword releaseKeyPassword
            }
        }`

const PROGUARD_KEEP_RULES = `
${PROGUARD_MARKER}
-keep class app.everybox.mailnative.** { *; }
-keep class expo.modules.** { *; }
-keep class net.zetetic.** { *; }
-keep class net.sqlcipher.** { *; }

# Jakarta Mail & Angus Mail load protocol providers and handlers reflectively
-keep class jakarta.mail.** { *; }
-keep class jakarta.activation.** { *; }
-keep class org.eclipse.angus.mail.** { *; }
-keep class org.eclipse.angus.activation.** { *; }
-keepclassmembers class * extends jakarta.mail.Service {
    public <init>(jakarta.mail.Session, jakarta.mail.URLName);
}

# Google Tink crypto primitives & Android Keystore integration
-keep class com.google.crypto.tink.** { *; }

# WebView JS bridge annotations
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Optional desktop/JSE references inside Jakarta/Angus Mail & Tink not present on Android
-dontwarn java.awt.**
-dontwarn java.beans.**
-dontwarn javax.naming.**
-dontwarn javax.activation.**
-dontwarn javax.security.auth.callback.**
-dontwarn javax.security.sasl.**
-dontwarn org.graalvm.nativeimage.**
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**
-dontwarn org.openjsse.**
-dontwarn com.sun.mail.**
-dontwarn com.google.errorprone.annotations.**
`

const RELEASE_GRADLE_PROPERTIES = [
  { key: 'android.enableMinifyInReleaseBuilds', value: 'true' },
  { key: 'android.enableProguardInReleaseBuilds', value: 'true' },
  { key: 'android.enableShrinkResourcesInReleaseBuilds', value: 'true' }
]

/**
 * Updates app/build.gradle so signingConfigs.release reads externalized credentials from
 * Gradle properties (with env fallback), buildTypes.release binds to signingConfigs.release
 * (never debug), release tasks fail fast when credentials or the keystore file are missing,
 * and minifyEnabled honors android.enableMinifyInReleaseBuilds.
 */
function applyReleaseSigningToBuildGradle(contents) {
  let out = contents

  // Honor android.enableMinifyInReleaseBuilds alongside android.enableProguardInReleaseBuilds
  out = out.replace(
    /def\s+enableProguardInReleaseBuilds\s*=\s*\(findProperty\('android\.enableProguardInReleaseBuilds'\)\s*\?:\s*false\)\.toBoolean\(\)/,
    "def enableProguardInReleaseBuilds = (findProperty('android.enableMinifyInReleaseBuilds') ?: findProperty('android.enableProguardInReleaseBuilds') ?: false).toBoolean()"
  )

  // Inject signingConfigs.release after signingConfigs.debug
  if (!out.includes(SIGNING_MARKER)) {
    const signingRe = /(signingConfigs\s*\{\s*debug\s*\{[\s\S]*?\}\s*)(\})/
    if (!signingRe.test(out)) {
      throw new Error('Could not locate signingConfigs.debug block in android/app/build.gradle')
    }
    out = out.replace(signingRe, `$1\n${RELEASE_SIGNING_BLOCK}\n    $2`)
  }

  // Bind buildTypes.release to signingConfigs.release (never signingConfigs.debug)
  const releaseBlockRe = /(buildTypes\s*\{[\s\S]*?\brelease\s*\{[\s\S]*?)signingConfig\s+signingConfigs\.debug/
  if (releaseBlockRe.test(out)) {
    out = out.replace(releaseBlockRe, '$1signingConfig signingConfigs.release')
  }

  return out
}

/**
 * Enables R8 minification and resource shrinking for release builds in gradle.properties.
 */
function applyReleaseProperties(properties) {
  const next = Array.isArray(properties) ? [...properties] : []
  for (const { key, value } of RELEASE_GRADLE_PROPERTIES) {
    const idx = next.findIndex((item) => item.type === 'property' && item.key === key)
    if (idx >= 0) {
      next[idx] = { ...next[idx], value }
    } else {
      next.push({ type: 'property', key, value })
    }
  }
  return next
}

/**
 * Appends required R8/ProGuard keep rules for native mail, Expo modules, SQLCipher,
 * Jakarta/Angus Mail, and Tink to android/app/proguard-rules.pro.
 */
function appendProGuardKeepRules(contents) {
  if (contents.includes(PROGUARD_MARKER)) return contents
  const trimmedEnd = contents.endsWith('\n') ? contents : `${contents}\n`
  return `${trimmedEnd}${PROGUARD_KEEP_RULES}`
}

function withReleaseSigning(config) {
  config = withAppBuildGradle(config, (mod) => {
    mod.modResults.contents = applyReleaseSigningToBuildGradle(mod.modResults.contents)
    return mod
  })

  config = withGradleProperties(config, (mod) => {
    mod.modResults = applyReleaseProperties(mod.modResults)
    return mod
  })

  config = withDangerousMod(config, [
    'android',
    async (mod) => {
      const proguardPath = path.join(mod.modRequest.platformProjectRoot, 'app', 'proguard-rules.pro')
      const existing = fs.existsSync(proguardPath) ? fs.readFileSync(proguardPath, 'utf8') : ''
      fs.mkdirSync(path.dirname(proguardPath), { recursive: true })
      fs.writeFileSync(proguardPath, appendProGuardKeepRules(existing), 'utf8')
      return mod
    }
  ])

  return config
}

withReleaseSigning.SIGNING_MARKER = SIGNING_MARKER
withReleaseSigning.PROGUARD_MARKER = PROGUARD_MARKER
withReleaseSigning.RELEASE_GRADLE_PROPERTIES = RELEASE_GRADLE_PROPERTIES
withReleaseSigning.applyReleaseSigningToBuildGradle = applyReleaseSigningToBuildGradle
withReleaseSigning.applyReleaseProperties = applyReleaseProperties
withReleaseSigning.appendProGuardKeepRules = appendProGuardKeepRules

module.exports = withReleaseSigning
