package app.everybox.mailnative

import android.content.Context
import android.util.Base64
import com.google.crypto.tink.Aead
import com.google.crypto.tink.KeyTemplates
import com.google.crypto.tink.aead.AeadConfig
import com.google.crypto.tink.integration.android.AndroidKeysetManager

/**
 * Hardware-backed secret vault using Google Tink AEAD (AES-256-GCM) wrapped by
 * Android Keystore (TEE / StrongBox). Replaces deprecated EncryptedSharedPreferences.
 */
internal class SecretVault(context: Context) {
  private val appContext = context.applicationContext
  private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

  @Volatile
  private var cachedAead: Aead? = null

  private fun aead(): Aead {
    cachedAead?.let { return it }
    synchronized(this) {
      cachedAead?.let { return it }
      AeadConfig.register()
      val manager = AndroidKeysetManager.Builder()
        .withSharedPref(appContext, KEYSET_NAME, KEYSET_PREF_FILE)
        .withKeyTemplate(KeyTemplates.get("AES256_GCM"))
        .withMasterKeyUri(MASTER_KEY_URI)
        .build()
      // Tink falls back to an unencrypted keyset when the Keystore cannot be used; refuse to store secrets that way
      check(manager.isUsingKeystore()) { "Android Keystore is unavailable, so secrets cannot be stored safely" }
      val keysetHandle = manager.keysetHandle
      val instance = keysetHandle.getPrimitive(Aead::class.java)
      cachedAead = instance
      return instance
    }
  }

  fun setSecret(key: String, value: String) {
    require(key.isNotBlank()) { "Secret key cannot be blank" }
    val ciphertext = aead().encrypt(
      value.toByteArray(Charsets.UTF_8),
      key.toByteArray(Charsets.UTF_8)
    )
    val encoded = Base64.encodeToString(ciphertext, Base64.NO_WRAP)
    prefs.edit().putString(key, encoded).apply()
  }

  fun getSecret(key: String): String? {
    if (key.isBlank()) return null
    val encoded = prefs.getString(key, null) ?: return null
    val ciphertext = Base64.decode(encoded, Base64.NO_WRAP)
    val plaintext = aead().decrypt(ciphertext, key.toByteArray(Charsets.UTF_8))
    return String(plaintext, Charsets.UTF_8)
  }

  fun deleteSecret(key: String) {
    if (key.isBlank()) return
    prefs.edit().remove(key).apply()
  }

  fun hasSecret(key: String): Boolean {
    if (key.isBlank()) return false
    return prefs.contains(key)
  }

  companion object {
    private const val PREFS_NAME = "everybox_secrets_v1"
    private const val KEYSET_NAME = "everybox_master_keyset"
    private const val KEYSET_PREF_FILE = "everybox_tink_keyset_v1"
    private const val MASTER_KEY_URI = "android-keystore://everybox_master_key_v1"
  }
}
