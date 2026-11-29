package app.everybox.mailnative

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Native Kotlin WorkManager periodic sync worker.
 * Runs in background without booting the React Native JS engine, checks configured
 * IMAP accounts for new unread Inbox messages, detects 2FA sign-in codes, and posts
 * actionable Android notifications directly via NotificationHelper.
 */
class BackgroundSyncWorker(
  appContext: Context,
  params: WorkerParameters
) : CoroutineWorker(appContext, params) {

  override suspend fun doWork(): Result {
    val prefs = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(KEY_ENABLED, false)) return Result.success()

    val rawAccounts = prefs.getString(KEY_ACCOUNTS_JSON, "[]") ?: "[]"
    val accounts = try { JSONArray(rawAccounts) } catch (_: Throwable) { JSONArray() }
    if (accounts.length() == 0) return Result.success()

    val vault = SecretVault(applicationContext)
    val engine = ImapSmtpEngine()
    val notifications = NotificationHelper(applicationContext)
    val lastUidPrefs = applicationContext.getSharedPreferences(LAST_UID_PREFS, Context.MODE_PRIVATE)

    for (i in 0 until accounts.length()) {
      val acc = accounts.optJSONObject(i) ?: continue
      val accountId = acc.optString("id")
      val accountName = acc.optString("name", "EveryBox")
      val email = acc.optString("email")
      val imapHost = acc.optString("imapHost")
      if (accountId.isBlank() || email.isBlank() || imapHost.isBlank()) continue

      val password = vault.getSecret("imap_pass:$accountId") ?: continue
      val cfg = ImapAccountConfig(
        email = email,
        username = acc.optString("username").takeIf { it.isNotBlank() } ?: email,
        password = password,
        imapHost = imapHost,
        imapPort = acc.optInt("imapPort", 993),
        imapSecure = acc.optBoolean("imapSecure", true),
        smtpHost = acc.optString("smtpHost", imapHost),
        smtpPort = acc.optInt("smtpPort", 465),
        smtpSecure = acc.optBoolean("smtpSecure", true),
        smtpUsername = null,
        smtpPassword = null
      )

      try {
        val syncRes = engine.syncAccount(cfg, maxInboxMessages = 10, maxSentMessages = 0)
        @Suppress("UNCHECKED_CAST")
        val messages = syncRes["messages"] as? List<Map<String, Any?>> ?: emptyList()
        val prevLastUid = lastUidPrefs.getLong(accountId, -1L)
        var maxUid = prevLastUid

        var notified = 0
        for (msg in messages) {
          val uid = (msg["uid"] as? Number)?.toLong() ?: continue
          if (uid > maxUid) maxUid = uid
          // On first baseline run, record watermark without spamming notifications
          if (prevLastUid < 0L) continue
          if (uid <= prevLastUid) continue

          val isRead = msg["isRead"] as? Boolean ?: false
          val isSelf = msg["isSelf"] as? Boolean ?: false
          if (isRead || isSelf || notified >= 3) continue

          val senderName = msg["fromName"]?.toString()?.takeIf { it.isNotBlank() }
            ?: msg["fromEmail"]?.toString()
            ?: "New Email"
          val senderEmail = msg["fromEmail"]?.toString().orEmpty()
          val subject = msg["subject"]?.toString() ?: "(No subject)"
          val snippet = msg["snippet"]?.toString() ?: ""
          val bodyText = msg["bodyText"]?.toString() ?: snippet
          val listUnsub = msg["listUnsubscribe"]?.toString()

          val otp = extractQuickOtp(subject, bodyText)
          val category = if (!listUnsub.isNullOrBlank() || isLikelyAutomated(senderEmail, subject)) {
            "updates"
          } else {
            "people"
          }

          notifications.showMailNotification(
            id = (accountId.hashCode() xor uid.toInt()) and 0x7fffffff,
            senderName = senderName,
            subject = subject,
            snippet = snippet,
            accountName = accountName,
            category = category,
            signInCode = otp,
            senderEmail = senderEmail
          )
          notified += 1
        }

        if (maxUid > prevLastUid) {
          lastUidPrefs.edit().putLong(accountId, maxUid).apply()
        }
      } catch (_: Throwable) {
        // Skip failing account; other accounts still sync
      }
    }

    return Result.success()
  }

  private fun isLikelyAutomated(email: String, subject: String): Boolean {
    val lower = email.lowercase()
    val local = lower.substringBefore("@")
    if (local.contains("noreply") || local.contains("no-reply") || local.contains("newsletter") || local.contains("notifications")) {
      return true
    }
    val s = subject.lowercase()
    return s.contains("receipt") || s.contains("newsletter") || s.contains("digest") || s.contains("invoice")
  }

  private fun extractQuickOtp(subject: String, body: String): String? {
    if (Regex("^\\s*(re|fwd?|fw)\\s*:", RegexOption.IGNORE_CASE).containsMatchIn(subject)) {
      return null
    }
    val combined = "${subject.take(300)}\n${body.take(1000)}"
    val intent = Regex(
      "\\b(verification\\s+code|sign[- ]?in\\s+code|login\\s+code|security\\s+code|one[- ]?time\\s+(code|passcode)|passcode|2fa|otp)\\b",
      RegexOption.IGNORE_CASE
    )
    if (!intent.containsMatchIn(combined)) return null
    val match = Regex("\\b(\\d{3}[\\s-]\\d{3}|\\d{6})\\b").find(combined) ?: return null
    val clean = match.groupValues[1].replace(Regex("[\\s-]"), "")
    return if (clean.length == 6) "${clean.substring(0, 3)} ${clean.substring(3)}" else clean
  }

  companion object {
    private const val PREFS_NAME = "everybox_bg_sync_v1"
    private const val LAST_UID_PREFS = "everybox_bg_last_uid_v1"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_ACCOUNTS_JSON = "accounts_json"
    private const val WORK_NAME = "everybox_periodic_mail_sync"

    fun configure(context: Context, enabled: Boolean, intervalMinutes: Int, accountsJson: String) {
      val appCtx = context.applicationContext
      val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit()
        .putBoolean(KEY_ENABLED, enabled)
        .putString(KEY_ACCOUNTS_JSON, accountsJson)
        .apply()

      val wm = WorkManager.getInstance(appCtx)
      if (!enabled) {
        wm.cancelUniqueWork(WORK_NAME)
        return
      }

      val safeInterval = maxOf(15, intervalMinutes).toLong()
      val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()

      val req = PeriodicWorkRequestBuilder<BackgroundSyncWorker>(safeInterval, TimeUnit.MINUTES)
        .setConstraints(constraints)
        .build()

      wm.enqueueUniquePeriodicWork(
        WORK_NAME,
        ExistingPeriodicWorkPolicy.UPDATE,
        req
      )
    }

    fun triggerNow(context: Context) {
      val appCtx = context.applicationContext
      val constraints = Constraints.Builder()
        .setRequiredNetworkType(NetworkType.CONNECTED)
        .build()
      val req = OneTimeWorkRequestBuilder<BackgroundSyncWorker>()
        .setConstraints(constraints)
        .build()
      WorkManager.getInstance(appCtx).enqueue(req)
    }
  }
}
