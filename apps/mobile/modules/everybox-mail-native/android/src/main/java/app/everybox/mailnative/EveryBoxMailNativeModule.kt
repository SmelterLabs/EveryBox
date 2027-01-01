package app.everybox.mailnative

import android.icu.util.Calendar
import android.os.Build
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

class EveryBoxMailNativeModule : Module() {
  private val vault: SecretVault by lazy {
    val ctx = appContext.reactContext
      ?: throw IllegalStateException("React context unavailable for SecretVault")
    SecretVault(ctx)
  }

  private val notifications: NotificationHelper by lazy {
    val ctx = appContext.reactContext
      ?: throw IllegalStateException("React context unavailable for NotificationHelper")
    NotificationHelper(ctx)
  }

  private val imapEngine = ImapSmtpEngine()
  private val syncing = ConcurrentHashMap.newKeySet<String>()

  private fun buildConfig(raw: Map<String, Any?>): ImapAccountConfig {
    val email = raw["email"]?.toString()?.trim().orEmpty()
    val username = raw["username"]?.toString()?.trim().takeUnless { it.isNullOrEmpty() } ?: email
    val secretKey = raw["passwordSecretKey"]?.toString()?.trim()
    val directPassword = raw["password"]?.toString()
    val password = if (!directPassword.isNullOrEmpty()) {
      directPassword
    } else if (!secretKey.isNullOrEmpty()) {
      vault.getSecret(secretKey) ?: throw IllegalStateException("Missing stored password for account")
    } else {
      throw IllegalArgumentException("Either password or passwordSecretKey is required")
    }

    val smtpSecretKey = raw["smtpPasswordSecretKey"]?.toString()?.trim()
    val smtpPassword = raw["smtpPassword"]?.toString()
      ?: smtpSecretKey?.let { vault.getSecret(it) }

    return ImapAccountConfig(
      email = email,
      username = username,
      password = password,
      imapHost = raw["imapHost"]?.toString()?.trim().orEmpty(),
      imapPort = (raw["imapPort"] as? Number)?.toInt() ?: 993,
      imapSecure = raw["imapSecure"] as? Boolean ?: true,
      smtpHost = raw["smtpHost"]?.toString()?.trim().orEmpty(),
      smtpPort = (raw["smtpPort"] as? Number)?.toInt() ?: 465,
      smtpSecure = raw["smtpSecure"] as? Boolean ?: true,
      smtpUsername = raw["smtpUsername"]?.toString()?.trim(),
      smtpPassword = smtpPassword
    )
  }

  override fun definition() = ModuleDefinition {
    Name("EveryBoxMailNative")

    Function("getNativeBridgeStatus") {
      mapOf(
        "engine" to "everybox-mail-native",
        "platform" to "android",
        "sdkInt" to Build.VERSION.SDK_INT,
        "ready" to true,
        "capabilities" to listOf(
          "keystore-tink-aead",
          "imap-angus",
          "smtp-angus",
          "notifications-2fa",
          "workmanager-sync",
          "imap-idle",
          "instant-notifications"
        )
      )
    }

    // The day the device's region starts its week on, 0 (Sunday) to 6 (Saturday). Android 14 and later
    // let the person pick it; that choice arrives as the locale's "fw" value.
    Function("getFirstDayOfWeek") {
      val locale = Locale.getDefault(Locale.Category.FORMAT)
      val chosen = listOf("sun", "mon", "tue", "wed", "thu", "fri", "sat").indexOf(locale.getUnicodeLocaleType("fw") ?: "")
      if (chosen >= 0) chosen else Calendar.getInstance(locale).firstDayOfWeek - 1
    }

    AsyncFunction("configureBackgroundSync") { enabled: Boolean, intervalMinutes: Int, accountsJson: String ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable for WorkManager")
      BackgroundSyncWorker.configure(ctx, enabled, intervalMinutes, accountsJson)
      true
    }

    AsyncFunction("setInstantNotifications") { enabled: Boolean ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable for instant notifications")
      InstantMailService.apply(ctx, enabled)
      true
    }

    AsyncFunction("watchInboxesWhileOpen") { open: Boolean ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable for the inbox watcher")
      if (open) InboxWatcher.hold(ctx, "app") else InboxWatcher.release(ctx, "app")
      true
    }

    AsyncFunction("mailCheckFinished") { checkId: Int ->
      MailCheck.finished(checkId)
      true
    }

    AsyncFunction("triggerBackgroundSyncNow") {
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable for WorkManager")
      BackgroundSyncWorker.triggerNow(ctx)
      true
    }

    AsyncFunction("ensureNotificationChannels") {
      notifications.ensureChannels()
      notifications.hasPermission()
    }

    AsyncFunction("showMailNotification") { payload: Map<String, Any?> ->
      val threadId = payload["threadId"]?.toString()
      // One notification per conversation: a further message replaces the earlier notification
      val id = threadId?.hashCode()?.and(0x7fffffff) ?: (System.currentTimeMillis() % 100000).toInt()
      notifications.showMailNotification(
        id = id,
        senderName = payload["senderName"]?.toString() ?: "New Email",
        subject = payload["subject"]?.toString() ?: "(No subject)",
        snippet = payload["snippet"]?.toString() ?: "",
        accountName = payload["accountName"]?.toString() ?: "EveryBox",
        category = payload["category"]?.toString() ?: "people",
        signInCode = payload["signInCode"]?.toString(),
        senderEmail = payload["senderEmail"]?.toString() ?: "",
        threadId = threadId
      )
    }

    AsyncFunction("setSecret") { key: String, value: String ->
      vault.setSecret(key, value)
      true
    }

    AsyncFunction("getSecret") { key: String ->
      vault.getSecret(key)
    }

    AsyncFunction("deleteSecret") { key: String ->
      vault.deleteSecret(key)
      true
    }

    AsyncFunction("hasSecret") { key: String ->
      vault.hasSecret(key)
    }

    // Requests to servers run outside the queue all other calls share, or one slow or hostile server would
    // hold up every account, the stored passwords and the notifications
    AsyncFunction("httpsGetWithoutRedirects") Coroutine { url: String, maxBytes: Int, timeoutMs: Int, publicOnly: Boolean ->
      withContext(Dispatchers.IO) { httpsGetWithoutRedirects(url, maxBytes, timeoutMs, publicOnly) }
    }

    AsyncFunction("httpsGetConditionalWithoutRedirects") Coroutine { url: String, maxBytes: Int, timeoutMs: Int, publicOnly: Boolean, ifNoneMatch: String?, ifModifiedSince: String? ->
      withContext(Dispatchers.IO) {
        httpsGetWithoutRedirects(url, maxBytes, timeoutMs, publicOnly, ifNoneMatch, ifModifiedSince)
      }
    }

    AsyncFunction("postJson") Coroutine { url: String, json: String, connectTimeoutMs: Int, timeoutMs: Int, maxBytes: Int, id: String ->
      withContext(Dispatchers.IO) { postJson(url, json, connectTimeoutMs, timeoutMs, maxBytes, id) }
    }

    AsyncFunction("postJsonWithHeaders") Coroutine { url: String, json: String, headers: Map<String, String>, connectTimeoutMs: Int, timeoutMs: Int, maxBytes: Int, id: String ->
      withContext(Dispatchers.IO) { postJson(url, json, connectTimeoutMs, timeoutMs, maxBytes, id, headers) }
    }

    AsyncFunction("cancelPost") { id: String ->
      cancelPost(id)
      true
    }

    AsyncFunction("testImapConnection") Coroutine { rawConfig: Map<String, Any?> ->
      withContext(Dispatchers.IO) { imapEngine.testConnection(buildConfig(rawConfig)) }
    }

    AsyncFunction("syncImapAccount") Coroutine { rawConfig: Map<String, Any?>, maxInbox: Int, maxSent: Int ->
      withContext(Dispatchers.IO) { syncOnce(buildConfig(rawConfig), maxInbox, maxSent, emptyMap()) }
    }

    AsyncFunction("syncImapAccountIncremental") Coroutine { rawConfig: Map<String, Any?>, maxInbox: Int, maxSent: Int, knownUidsJson: String ->
      withContext(Dispatchers.IO) { syncOnce(buildConfig(rawConfig), maxInbox, maxSent, parseKnownUids(knownUidsJson)) }
    }

    AsyncFunction("applyImapMutation") Coroutine { rawConfig: Map<String, Any?>, action: String, folderPath: String, uid: Double, targetFolderPath: String? ->
      withContext(Dispatchers.IO) { imapEngine.applyMutation(buildConfig(rawConfig), action, folderPath, uid.toLong(), targetFolderPath) }
    }

    AsyncFunction("applyImapMutations") Coroutine { rawConfig: Map<String, Any?>, action: String, folderPath: String, uids: List<Double>, targetFolderPath: String? ->
      withContext(Dispatchers.IO) { imapEngine.applyMutations(buildConfig(rawConfig), action, folderPath, uids.map { it.toLong() }, targetFolderPath) }
    }

    AsyncFunction("sendImapMessage") Coroutine { rawConfig: Map<String, Any?>, payload: Map<String, Any?> ->
      withContext(Dispatchers.IO) { send(buildConfig(rawConfig), payload) }
    }
  }

  private fun parseKnownUids(knownUidsJson: String): Map<String, Pair<Long, Set<Long>>> {
    val known = mutableMapOf<String, Pair<Long, Set<Long>>>()
    if (knownUidsJson.isNotBlank()) {
      try {
        val root = JSONObject(knownUidsJson)
        val keys = root.keys()
        while (keys.hasNext()) {
          val folderPath = keys.next()
          val entry = root.optJSONObject(folderPath) ?: continue
          val uidValidity = entry.optLong("uidValidity", 0L)
          val arr = entry.optJSONArray("uids") ?: continue
          val set = HashSet<Long>(arr.length())
          for (i in 0 until arr.length()) {
            set.add(arr.optLong(i))
          }
          if (uidValidity != 0L && set.isNotEmpty()) {
            known[folderPath] = uidValidity to set
          }
        }
      } catch (_: Throwable) {
        // Fall back to full fetch if malformed
      }
    }
    return known
  }

  // The app stops waiting for a sync after two minutes and asks again. A server that never finishes must not
  // collect one more waiting thread each time, so an account has one sync on the network at most.
  private fun syncOnce(cfg: ImapAccountConfig, maxInbox: Int, maxSent: Int, known: Map<String, Pair<Long, Set<Long>>>): Map<String, Any?> {
    val key = "${cfg.username}@${cfg.imapHost}"
    check(syncing.add(key)) { "The mail server is still busy with the last check. EveryBox tries again by itself." }
    try {
      return imapEngine.syncAccount(cfg, maxInbox, maxSent, known)
    } finally {
      syncing.remove(key)
    }
  }

  private fun send(cfg: ImapAccountConfig, payload: Map<String, Any?>): Map<String, Any?> {
    fun addresses(key: String) = (payload[key] as? List<*>)?.map { it.toString() } ?: emptyList()
    return imapEngine.sendMessage(
      cfg = cfg,
      fromName = payload["fromName"]?.toString(),
      toList = addresses("to"),
      ccList = addresses("cc"),
      bccList = addresses("bcc"),
      subject = payload["subject"]?.toString() ?: "(No subject)",
      bodyText = payload["bodyText"]?.toString() ?: "",
      inReplyTo = payload["inReplyTo"]?.toString(),
      references = payload["references"]?.toString(),
      sentFolderPath = payload["sentFolderPath"]?.toString()
    )
  }
}
