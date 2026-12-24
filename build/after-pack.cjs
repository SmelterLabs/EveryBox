// Electron Fuses hardening applied after electron-builder packs the app.
// Disables RunAsNode, NODE_OPTIONS, and V8 inspect arguments, and enables cookie
// encryption plus ASAR integrity validation so local tampering is blocked.
const path = require('path')
const { flipFuses, FuseVersion, FuseV1Options } = require('@electron/fuses')

exports.default = async function afterPack(context) {
  const { electronPlatformName, appOutDir, packager } = context
  const exeName =
    electronPlatformName === 'win32'
      ? `${packager.appInfo.productFilename}.exe`
      : electronPlatformName === 'linux'
        ? packager.executableName
        : packager.appInfo.productFilename
  const executablePath = path.join(appOutDir, exeName)

  await flipFuses(executablePath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  })
}
