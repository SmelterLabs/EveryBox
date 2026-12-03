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
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

/**
 * The scheduled background check (WorkManager, every 15 minutes at best). It runs the app's own mail check
 * without a screen, so every account type is synced, stored and announced the same way as when the app is open.
 */
class BackgroundSyncWorker(
  appContext: Context,
  params: WorkerParameters
) : CoroutineWorker(appContext, params) {

  override suspend fun doWork(): Result {
    val prefs = applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    if (!prefs.getBoolean(KEY_ENABLED, false)) return Result.success()
    withTimeoutOrNull(3 * 60_000L) {
      suspendCancellableCoroutine { done ->
        MailCheck.run(applicationContext) { if (done.isActive) done.resume(Unit) }
      }
    }
    return Result.success()
  }

  companion object {
    private const val PREFS_NAME = "everybox_bg_sync_v1"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_ACCOUNTS_JSON = "accounts_json"
    private const val WORK_NAME = "everybox_periodic_mail_sync"

    /** The IMAP accounts the app last reported, by account id, with passwords read from the secret vault. */
    internal fun storedImapAccounts(context: Context): Map<String, ImapAccountConfig> {
      val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      val accounts = JSONArray(prefs.getString(KEY_ACCOUNTS_JSON, "[]"))
      val vault = SecretVault(context)
      val out = mutableMapOf<String, ImapAccountConfig>()
      for (i in 0 until accounts.length()) {
        val acc = accounts.getJSONObject(i)
        val id = acc.getString("id")
        val password = vault.getSecret("imap_pass:$id") ?: continue
        out[id] = ImapAccountConfig(
          email = acc.getString("email"),
          username = acc.getString("username"),
          password = password,
          imapHost = acc.getString("imapHost"),
          imapPort = acc.getInt("imapPort"),
          imapSecure = acc.getBoolean("imapSecure"),
          smtpHost = acc.getString("smtpHost"),
          smtpPort = acc.getInt("smtpPort"),
          smtpSecure = acc.getBoolean("smtpSecure"),
          smtpUsername = null,
          smtpPassword = null
        )
      }
      return out
    }

    fun configure(context: Context, enabled: Boolean, intervalMinutes: Int, accountsJson: String) {
      val appCtx = context.applicationContext
      val prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      prefs.edit()
        .putBoolean(KEY_ENABLED, enabled)
        .putString(KEY_ACCOUNTS_JSON, accountsJson)
        .apply()
      InboxWatcher.refresh(appCtx)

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
