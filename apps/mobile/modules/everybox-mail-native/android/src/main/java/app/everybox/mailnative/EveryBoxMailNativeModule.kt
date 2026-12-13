package app.everybox.mailnative

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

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
          "instant-notifications"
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
      val cleanDest = destPath.removePrefix("file://")
      imapEngine.downloadAttachment(cfg, folderPath, uid.toLong(), partId, filename, cleanDest)
    }

    AsyncFunction("getNetworkState") {
      val ctx = appContext.reactContext
        ?: return@AsyncFunction mapOf("isConnected" to false, "isWifi" to false, "isMetered" to true)
      val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        ?: return@AsyncFunction mapOf("isConnected" to false, "isWifi" to false, "isMetered" to true)
      val network = cm.activeNetwork
        ?: return@AsyncFunction mapOf("isConnected" to false, "isWifi" to false, "isMetered" to true)
      val caps = cm.getNetworkCapabilities(network)
        ?: return@AsyncFunction mapOf("isConnected" to false, "isWifi" to false, "isMetered" to true)
      val isConnected = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
      val isWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
        caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
      val isMetered = cm.isActiveNetworkMetered || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
      mapOf(
        "isConnected" to isConnected,
        "isWifi" to isWifi,
        "isMetered" to isMetered
      )
    }

    AsyncFunction("openAttachmentExternally") { localPath: String, mimeType: String ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable")
      val file = File(localPath.removePrefix("file://"))
      if (!file.exists()) {
        return@AsyncFunction mapOf("ok" to false, "error" to "File not found")
      }
      val authority = "${ctx.packageName}.everybox.fileprovider"
      val uri = FileProvider.getUriForFile(ctx, authority, file)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, mimeType.ifBlank { "application/octet-stream" })
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      try {
        ctx.startActivity(Intent.createChooser(intent, "Open with").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        mapOf("ok" to true)
      } catch (e: Throwable) {
        mapOf("ok" to false, "error" to (e.message ?: "No app available to open this file"))
      }
    }

    AsyncFunction("saveAttachmentToDownloads") { localPath: String, filename: String, mimeType: String ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable")
      val src = File(localPath.removePrefix("file://"))
      if (!src.exists()) {
        return@AsyncFunction mapOf("ok" to false, "error" to "Cached attachment not found")
      }
      val safeName = filename.ifBlank { src.name }
      val safeMime = mimeType.ifBlank { "application/octet-stream" }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val values = ContentValues().apply {
          put(MediaStore.Downloads.DISPLAY_NAME, safeName)
          put(MediaStore.Downloads.MIME_TYPE, safeMime)
          put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
        }
        val resolver = ctx.contentResolver
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
          ?: return@AsyncFunction mapOf("ok" to false, "error" to "Could not create file in Downloads")
        resolver.openOutputStream(uri)?.use { out ->
          FileInputStream(src).use { input -> input.copyTo(out) }
        }
        mapOf("ok" to true, "savedPath" to uri.toString())
      } else {
        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        dir.mkdirs()
        val dest = File(dir, safeName)
        FileInputStream(src).use { input ->
          FileOutputStream(dest).use { out -> input.copyTo(out) }
        }
        mapOf("ok" to true, "savedPath" to dest.absolutePath)
      }
    }

    AsyncFunction("resizeImageFile") { inputPath: String, maxDimension: Int, quality: Int ->
      val ctx = appContext.reactContext
        ?: throw IllegalStateException("React context unavailable")
      val src = File(inputPath.removePrefix("file://"))
      if (!src.exists()) {
        return@AsyncFunction mapOf("ok" to false, "error" to "Source image not found")
      }
      val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
      BitmapFactory.decodeFile(src.absolutePath, opts)
      val origW = opts.outWidth
      val origH = opts.outHeight
      if (origW <= 0 || origH <= 0) {
        return@AsyncFunction mapOf("ok" to false, "error" to "Unsupported image format")
      }
      val maxDim = maxDimension.coerceIn(320, 4096)
      var sampleSize = 1
      while ((origW / sampleSize) > maxDim * 2 || (origH / sampleSize) > maxDim * 2) {
        sampleSize *= 2
      }
      val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
      val decoded = BitmapFactory.decodeFile(src.absolutePath, decodeOpts)
        ?: return@AsyncFunction mapOf("ok" to false, "error" to "Could not decode image")
      val scale = minOf(1.0f, maxDim.toFloat() / maxOf(decoded.width, decoded.height).toFloat())
      val finalBmp = if (scale < 0.99f) {
        val targetW = maxOf(1, (decoded.width * scale).toInt())
        val targetH = maxOf(1, (decoded.height * scale).toInt())
        Bitmap.createScaledBitmap(decoded, targetW, targetH, true).also {
          if (it !== decoded) decoded.recycle()
        }
      } else {
        decoded
      }
      val outDir = File(ctx.cacheDir, "everybox-compressed")
      outDir.mkdirs()
      val outFile = File(outDir, "cmp-${System.currentTimeMillis()}-${src.nameWithoutExtension}.jpg")
      FileOutputStream(outFile).use { out ->
        finalBmp.compress(Bitmap.CompressFormat.JPEG, quality.coerceIn(40, 95), out)
      }
      finalBmp.recycle()
      mapOf(
        "ok" to true,
        "localPath" to outFile.absolutePath,
        "sizeBytes" to outFile.length(),
        "mimeType" to "image/jpeg"
      )
    }

    AsyncFunction("sendImapMessage") { rawConfig: Map<String, Any?>, payload: Map<String, Any?> ->
      val cfg = buildConfig(rawConfig)
      @Suppress("UNCHECKED_CAST")
      val toList = (payload["to"] as? List<*>)?.map { it.toString() } ?: emptyList()
      @Suppress("UNCHECKED_CAST")
      val ccList = (payload["cc"] as? List<*>)?.map { it.toString() } ?: emptyList()
      @Suppress("UNCHECKED_CAST")
      val bccList = (payload["bcc"] as? List<*>)?.map { it.toString() } ?: emptyList()
      val rawAttachments = payload["attachments"] as? List<*> ?: emptyList<Any?>()
      val attachments = rawAttachments.mapNotNull { entry ->
        val map = entry as? Map<*, *> ?: return@mapNotNull null
        val path = map["localPath"]?.toString()?.removePrefix("file://")?.trim().orEmpty()
        if (path.isEmpty()) return@mapNotNull null
        OutgoingAttachmentSpec(
          localPath = path,
          filename = map["filename"]?.toString()?.trim().orEmpty().ifEmpty { "attachment" },
          mimeType = map["mimeType"]?.toString()?.trim().orEmpty().ifEmpty { "application/octet-stream" }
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
