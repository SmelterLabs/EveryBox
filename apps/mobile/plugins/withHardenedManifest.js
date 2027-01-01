const { withAndroidManifest } = require('@expo/config-plugins')

const DISALLOWED_RELEASE_PERMISSIONS = [
  'android.permission.SYSTEM_ALERT_WINDOW',
  'android.permission.READ_EXTERNAL_STORAGE',
  'android.permission.WRITE_EXTERNAL_STORAGE'
]

/**
 * Strips overly broad permissions from the main/release AndroidManifest.xml and adds
 * `tools:node="remove"` entries so transitive libraries cannot re-introduce them during
 * release manifest merging. Debug builds keep `app/src/debug/AndroidManifest.xml` untouched.
 */
function stripDisallowedManifestPermissions(manifest) {
  if (!manifest || typeof manifest !== 'object') return manifest
  manifest.$ = manifest.$ || {}
  if (!manifest.$['xmlns:tools']) {
    manifest.$['xmlns:tools'] = 'http://schemas.android.com/tools'
  }
  const disallowed = new Set(DISALLOWED_RELEASE_PERMISSIONS)
  const existing = Array.isArray(manifest['uses-permission']) ? manifest['uses-permission'] : []
  const kept = existing.filter((entry) => !disallowed.has(entry?.$?.['android:name']))
  for (const perm of DISALLOWED_RELEASE_PERMISSIONS) {
    kept.push({
      $: {
        'android:name': perm,
        'tools:node': 'remove'
      }
    })
  }
  manifest['uses-permission'] = kept
  return manifest
}

function withHardenedManifest(config) {
  return withAndroidManifest(config, (mod) => {
    stripDisallowedManifestPermissions(mod.modResults.manifest)
    return mod
  })
}

withHardenedManifest.DISALLOWED_RELEASE_PERMISSIONS = DISALLOWED_RELEASE_PERMISSIONS
withHardenedManifest.stripDisallowedManifestPermissions = stripDisallowedManifestPermissions

module.exports = withHardenedManifest
