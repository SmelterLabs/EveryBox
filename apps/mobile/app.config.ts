import type { ExpoConfig } from 'expo/config'

const googleAndroidClientId = (process.env.EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID || '').trim()
const googleReversedScheme = googleAndroidClientId.endsWith('.apps.googleusercontent.com')
  ? `com.googleusercontent.apps.${googleAndroidClientId.replace(/\.apps\.googleusercontent\.com$/, '')}`
  : null

const config: ExpoConfig = {
  name: 'EveryBox',
  slug: 'everybox',
  version: '0.1.0',
  scheme: googleReversedScheme ? ['everybox', googleReversedScheme] : 'everybox',
  orientation: 'default',
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  icon: '../../build/icon.png',
  splash: {
    image: '../../build/icon.png',
    resizeMode: 'contain',
    backgroundColor: '#11151d'
  },
  android: {
    package: 'app.everybox.mobile',
    versionCode: 1,
    edgeToEdgeEnabled: true,
    allowBackup: false,
    adaptiveIcon: {
      foregroundImage: '../../build/icon.png',
      backgroundColor: '#11151d'
    },
    softwareKeyboardLayoutMode: 'resize'
  },
  plugins: [
    'expo-router',
    './plugins/withMailPackaging',
    './plugins/withNoDataExtraction',
    './plugins/withHardenedManifest',
    './plugins/withReleaseSigning',
    [
      'expo-sqlite',
      {
        enableFTS: true,
        useSQLCipher: true
      }
    ]
  ],
  experiments: {
    typedRoutes: true
  }
}

export default config
