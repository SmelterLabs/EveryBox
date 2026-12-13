package app.everybox.mailnative

import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Build
import androidx.core.content.FileProvider
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File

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
          "instant-notifications",
          "imap-attachment-stream",
          "fileprovider-open"
        )
      )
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

    AsyncFunction("httpsGetWithoutRedirects") { url: String, maxBytes: Int, timeoutMs: Int ->
      httpsGetWithoutRedirects(url, maxBytes, timeoutMs)
    }

    AsyncFunction("testImapConnection") { rawConfig: Map<String, Any?> ->
      val cfg = buildConfig(rawConfig)
      imapEngine.testConnection(cfg)
    }

    AsyncFunction("syncImapAccount") { rawConfig: Map<String, Any?>, maxInbox: Int, maxSent: Int ->
      val cfg = buildConfig(rawConfig)
      imapEngine.syncAccount(cfg, maxInbox, maxSent)
    }

    AsyncFunction("syncImapAccountIncremental") { rawConfig: Map<String, Any?>, maxInbox: Int, maxSent: Int, knownUidsJson: String ->
      val cfg = buildConfig(rawConfig)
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
      imapEngine.syncAccount(cfg, maxInbox, maxSent, known)
    }

    AsyncFunction("applyImapMutation") { rawConfig: Map<String, Any?>, action: String, folderPath: String, uid: Double, targetFolderPath: String? ->
      val cfg = buildConfig(rawConfig)
      imapEngine.applyMutation(cfg, action, folderPath, uid.toLong(), targetFolderPath)
    }

    AsyncFunction("applyImapMutations") { rawConfig: Map<String, Any?>, action: String, folderPath: String, uids: List<Double>, targetFolderPath: String? ->
      val cfg = buildConfig(rawConfig)
      imapEngine.applyMutations(cfg, action, folderPath, uids.map { it.toLong() }, targetFolderPath)
    }

    AsyncFunction("downloadImapAttachment") { rawConfig: Map<String, Any?>, folderPath: String, uid: Double, partId: String?, filename: String?, destPath: String ->
      val cfg = buildConfig(rawConfig)
      imapEngine.downloadAttachment(cfg, folderPath, uid.toLong(), partId, filename, destPath)
    }

    AsyncFunction("openAttachmentFile") { filePath: String, mimeType: String ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable for FileProvider")
      val cleanPath = if (filePath.startsWith("file://")) filePath.removePrefix("file://") else filePath
      val file = File(cleanPath)
      if (!file.isFile) {
        return@AsyncFunction mapOf("ok" to false, "error" to "Cached attachment file not found.")
      }
      val authority = "${ctx.packageName}.everybox.fileprovider"
      val contentUri = FileProvider.getUriForFile(ctx, authority, file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(contentUri, mimeType.ifBlank { "*/*" })
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      try {
        ctx.startActivity(intent)
        mapOf("ok" to true)
      } catch (_: ActivityNotFoundException) {
        mapOf("ok" to false, "error" to "No installed app can open this file type.")
      }
    }

    AsyncFunction("sendImapMessage") { rawConfig: Map<String, Any?>, payload: Map<String, Any?> ->
      val cfg = buildConfig(rawConfig)
      @Suppress("UNCHECKED_CAST")
      val toList = (payload["to"] as? List<*>)?.map { it.toString() } ?: emptyList()
      @Suppress("UNCHECKED_CAST")
      val ccList = (payload["cc"] as? List<*>)?.map { it.toString() } ?: emptyList()
      @Suppress("UNCHECKED_CAST")
      val bccList = (payload["bcc"] as? List<*>)?.map { it.toString() } ?: emptyList()
      val rawAttachments = (payload["attachments"] as? List<*>) ?: emptyList<Any?>()
      val attachments = rawAttachments.mapNotNull { item ->
        val m = item as? Map<*, *> ?: return@mapNotNull null
        val localPath = m["localPath"]?.toString()?.trim().orEmpty()
        if (localPath.isEmpty()) return@mapNotNull null
        NativeOutboundAttachment(
          localPath = if (localPath.startsWith("file://")) localPath.removePrefix("file://") else localPath,
          filename = m["filename"]?.toString()?.trim().orEmpty().ifEmpty { File(localPath).name },
          mimeType = m["mimeType"]?.toString()?.trim().orEmpty().ifEmpty { "application/octet-stream" }
        )
      }

      imapEngine.sendMessage(
        cfg = cfg,
        fromName = payload["fromName"]?.toString(),
        toList = toList,
        ccList = ccList,
        bccList = bccList,
        subject = payload["subject"]?.toString() ?: "(No subject)",
        bodyText = payload["bodyText"]?.toString() ?: "",
        inReplyTo = payload["inReplyTo"]?.toString(),
        references = payload["references"]?.toString(),
        sentFolderPath = payload["sentFolderPath"]?.toString(),
        attachments = attachments
      )
    }
  }
}
