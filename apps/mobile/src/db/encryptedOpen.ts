// Opens the mail database with SQLCipher. This file has no native imports so the key handling can be tested
// on its own; mobileDatabase.ts passes in the real vault and expo-sqlite.

export const DB_KEY_SECRET = 'everybox_db_key_v1'

export interface SqlConnection {
  execSync(source: string): void
  getFirstSync<T>(source: string): T | null
}

// The key is 32 random bytes kept in the Keystore-backed secret vault and applied as a raw key, so SQLCipher
// skips its passphrase derivation. A database left by an older version without encryption is copied into the
// encrypted file once with sqlcipher_export and then deleted. Any failure to read or store the key throws and
// leaves the database closed.
export async function openEncryptedDatabase<D extends SqlConnection>(io: {
  vault: {
    getSecret(key: string): Promise<string | null>
    setSecret(key: string, value: string): Promise<boolean>
  }
  randomHex: () => string
  open: () => D
  // Absolute path of the old unencrypted file, which may not exist
  legacyPath: string
  removeLegacy: () => void
}): Promise<D> {
  let key = await io.vault.getSecret(DB_KEY_SECRET)
  if (key === null) {
    if (!(await io.vault.setSecret(DB_KEY_SECRET, io.randomHex()))) {
      throw new Error('The mail database key could not be saved, so the database stays closed.')
    }
    key = await io.vault.getSecret(DB_KEY_SECRET)
  }
  if (!key || !/^[0-9a-f]{64}$/.test(key)) {
    throw new Error('The mail database key could not be read, so the database stays closed.')
  }

  const db = io.open()
  // Must be the first statement on the connection
  db.execSync(`PRAGMA key = "x'${key}'";`)
  // Reading the schema fails here when the key does not match the file
  const tables = db.getFirstSync<{ n: number }>('SELECT count(*) AS n FROM sqlite_master;')?.n ?? 0

  db.execSync(`ATTACH DATABASE '${io.legacyPath.replace(/'/g, "''")}' AS legacy KEY '';`)
  const legacyTables = db.getFirstSync<{ n: number }>('SELECT count(*) AS n FROM legacy.sqlite_master;')?.n ?? 0
  if (legacyTables > 0 && tables === 0) {
    // sqlcipher_export does not copy user_version, which the schema migrations depend on
    const version = Number(db.getFirstSync<{ user_version: number }>('PRAGMA legacy.user_version;')?.user_version ?? 0)
    db.execSync(`BEGIN; SELECT sqlcipher_export('main', 'legacy'); PRAGMA main.user_version = ${version}; COMMIT;`)
  }
  db.execSync('DETACH DATABASE legacy;')
  if (legacyTables > 0) io.removeLegacy()
  return db
}
