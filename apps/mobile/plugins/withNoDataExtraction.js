const fs = require('fs')
const { withAndroidManifest, withDangerousMod } = require('@expo/config-plugins')

// allowBackup=false stops cloud backup but not the Android 12+ device-to-device transfer, so every
// storage domain is excluded from both explicitly
const DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external', 'device_root', 'device_file', 'device_database', 'device_sharedpref']
const EXCLUDES = DOMAINS.map((domain) => `    <exclude domain="${domain}" path="." />`).join('\n')
const RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${EXCLUDES}
  </cloud-backup>
  <device-transfer>
${EXCLUDES}
  </device-transfer>
</data-extraction-rules>
`

/**
 * Keeps mail, tokens and settings on this device: nothing is copied by cloud backup or by a
 * device-to-device transfer.
 */
module.exports = function withNoDataExtraction(config) {
  const withRules = withDangerousMod(config, [
    'android',
    async (mod) => {
      const dir = `${mod.modRequest.platformProjectRoot}/app/src/main/res/xml`
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(`${dir}/data_extraction_rules.xml`, RULES)
      return mod
    }
  ])
  return withAndroidManifest(withRules, (mod) => {
    const app = mod.modResults.manifest.application[0]
    app.$['android:dataExtractionRules'] = '@xml/data_extraction_rules'
    app.$['android:fullBackupContent'] = 'false'
    return mod
  })
}
