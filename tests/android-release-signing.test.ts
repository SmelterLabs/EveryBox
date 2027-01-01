import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { describe, expect, it } from 'vitest'

const require = createRequire(import.meta.url)

const withReleaseSigning = require('../apps/mobile/plugins/withReleaseSigning.js') as {
  SIGNING_MARKER: string
  PROGUARD_MARKER: string
  applyReleaseSigningToBuildGradle: (contents: string) => string
  applyReleaseProperties: (
    properties: Array<{ type: string; key?: string; value?: string }>
  ) => Array<{ type: string; key?: string; value?: string }>
  appendProGuardKeepRules: (contents: string) => string
}

const SAMPLE_BUILD_GRADLE = `
def enableProguardInReleaseBuilds = (findProperty('android.enableProguardInReleaseBuilds') ?: false).toBoolean()

android {
    namespace 'app.everybox.mobile'
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution! In production, you need to generate your own keystore file.
            signingConfig signingConfigs.debug
            shrinkResources (findProperty('android.enableShrinkResourcesInReleaseBuilds')?.toBoolean() ?: false)
            minifyEnabled enableProguardInReleaseBuilds
            proguardFiles getDefaultProguardFile("proguard-android.txt"), "proguard-rules.pro"
        }
    }
}
`

describe('Android release signing & R8 Expo config plugin', () => {
  it('configures externalized signingConfigs.release, binds buildTypes.release to it, and never falls back to debug.keystore', () => {
    const transformed = withReleaseSigning.applyReleaseSigningToBuildGradle(SAMPLE_BUILD_GRADLE)

    // Externalized credentials via Gradle properties with System.getenv fallback
    expect(transformed).toContain("resolveReleaseProp('EVERYBOX_UPLOAD_STORE_FILE')")
    expect(transformed).toContain("resolveReleaseProp('EVERYBOX_UPLOAD_STORE_PASSWORD')")
    expect(transformed).toContain("resolveReleaseProp('EVERYBOX_UPLOAD_KEY_ALIAS')")
    expect(transformed).toContain("resolveReleaseProp('EVERYBOX_UPLOAD_KEY_PASSWORD')")
    expect(transformed).toContain('findProperty(propName)')
    expect(transformed).toContain('System.getenv(propName)')

    // Fails release tasks clearly if any property or keystore file is missing, without breaking debug tasks
    expect(transformed).toContain('gradle.startParameter.taskNames')
    expect(transformed).toContain('throw new GradleException')
    expect(transformed).toContain('!ksFile.isFile()')

    // Honors android.enableMinifyInReleaseBuilds in build.gradle
    expect(transformed).toContain("findProperty('android.enableMinifyInReleaseBuilds')")

    // Debug buildType keeps signingConfigs.debug; release buildType uses signingConfigs.release (never debug)
    const debugBlock = transformed.match(/buildTypes\s*\{[\s\S]*?debug\s*\{([\s\S]*?)\}\s*release\s*\{/)?.[1] ?? ''
    const releaseBlock = transformed.match(/buildTypes\s*\{[\s\S]*?release\s*\{([\s\S]*?)\}\s*\}/)?.[1] ?? ''
    expect(debugBlock).toContain('signingConfig signingConfigs.debug')
    expect(releaseBlock).toContain('signingConfig signingConfigs.release')
    expect(releaseBlock).not.toContain('signingConfigs.debug')
    expect(releaseBlock).not.toContain('debug.keystore')

    // Running twice is idempotent
    expect(withReleaseSigning.applyReleaseSigningToBuildGradle(transformed)).toBe(transformed)
  })

  it('enables R8 minification and resource shrinking in gradle.properties', () => {
    const initial = [
      { type: 'property', key: 'android.useAndroidX', value: 'true' },
      { type: 'property', key: 'android.enableMinifyInReleaseBuilds', value: 'false' }
    ]
    const updated = withReleaseSigning.applyReleaseProperties(initial)
    const byKey = new Map(updated.filter((p) => p.type === 'property').map((p) => [p.key, p.value]))

    expect(byKey.get('android.useAndroidX')).toBe('true')
    expect(byKey.get('android.enableMinifyInReleaseBuilds')).toBe('true')
    expect(byKey.get('android.enableProguardInReleaseBuilds')).toBe('true')
    expect(byKey.get('android.enableShrinkResourcesInReleaseBuilds')).toBe('true')
    expect(updated.filter((p) => p.key === 'android.enableMinifyInReleaseBuilds')).toHaveLength(1)
  })

  it('appends ProGuard keep rules for native mail, Expo, SQLCipher, Jakarta Mail, and Tink idempotently', () => {
    const base = '# Existing rules\n-keep class com.swmansion.reanimated.** { *; }\n'
    const once = withReleaseSigning.appendProGuardKeepRules(base)
    expect(once).toContain('app.everybox.mailnative.**')
    expect(once).toContain('expo.modules.**')
    expect(once).toContain('net.zetetic.**')
    expect(once).toContain('jakarta.mail.**')
    expect(once).toContain('org.eclipse.angus.mail.**')
    expect(once).toContain('com.google.crypto.tink.**')
    expect(withReleaseSigning.appendProGuardKeepRules(once)).toBe(once)
  })

  it('registers withReleaseSigning in app.config.ts and ignores *.jks and *.keystore in .gitignore', () => {
    const appConfig = readFileSync('apps/mobile/app.config.ts', 'utf8')
    expect(appConfig).toContain('./plugins/withReleaseSigning')

    const gitignore = readFileSync('.gitignore', 'utf8')
    expect(gitignore).toMatch(/^\*\.keystore$/m)
    expect(gitignore).toMatch(/^\*\.jks$/m)
  })
})
