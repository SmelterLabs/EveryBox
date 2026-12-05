package app.everybox.mailnative

import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Instant notifications: an opt-in foreground service that keeps the IMAP Inbox connections open while the
 * app is closed. An alarm set a minute ahead (Android delivers it later on a sleeping phone, about every
 * minute and a half on the test device) wakes the phone to ask the other account types for new mail and to
 * make sure the Inbox connections still answer. Android requires the permanent notification it shows.
 */
class InstantMailService : Service() {

  override fun onCreate() {
    super.onCreate()
    NotificationHelper(this).ensureChannels()
    val notification = NotificationCompat.Builder(this, NotificationHelper.CHANNEL_INSTANT)
      .setSmallIcon(android.R.drawable.ic_dialog_email)
      .setContentTitle("Instant notifications are on")
      .setContentText("EveryBox is watching for new mail")
      .setOngoing(true)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .setContentIntent(
        PendingIntent.getActivity(
          this,
          0,
          packageManager.getLaunchIntentForPackage(packageName),
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
      )
      .build()
    ServiceCompat.startForeground(
      this,
      NOTIFICATION_ID,
      notification,
      if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
    )
    InboxWatcher.hold(this, HOLDER)
    tick(this)
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

  override fun onDestroy() {
    (getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(tickIntent(this))
    InboxWatcher.release(this, HOLDER)
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  companion object {
    internal const val ACTION_TICK = "app.everybox.mailnative.INSTANT_TICK"
    private const val HOLDER = "instant"
    private const val NOTIFICATION_ID = 0x45424f58
    private const val TICK_MS = 60_000L
    private const val PREFS_NAME = "everybox_instant_v1"
    private const val KEY_ENABLED = "enabled"

    fun isEnabled(context: Context): Boolean =
      context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    /** Records the person's choice and starts or stops the service to match. */
    fun apply(context: Context, enabled: Boolean) {
      val appContext = context.applicationContext
      appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, enabled).apply()
      val intent = Intent(appContext, InstantMailService::class.java)
      if (enabled) ContextCompat.startForegroundService(appContext, intent) else appContext.stopService(intent)
    }

    private fun tickIntent(context: Context): PendingIntent =
      PendingIntent.getBroadcast(
        context.applicationContext,
        0,
        Intent(context.applicationContext, InstantMailRestartReceiver::class.java).setAction(ACTION_TICK),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )

    /**
     * One round: set the next round for a minute from now, make sure the Inbox connections still answer,
     * and check the accounts no server announces mail for. A plain timer stops when the phone sleeps; the
     * alarm wakes it, though Android holds alarms back while the phone is in deep sleep.
     */
    internal fun tick(context: Context) {
      val appContext = context.applicationContext
      (appContext.getSystemService(Context.ALARM_SERVICE) as AlarmManager).setAndAllowWhileIdle(
        AlarmManager.ELAPSED_REALTIME_WAKEUP,
        SystemClock.elapsedRealtime() + TICK_MS,
        tickIntent(appContext)
      )
      InboxWatcher.checkConnections()
      // When the app is already open on screen, its foreground timer handles polled accounts directly
      if (!InboxWatcher.isAppInForeground()) {
        MailCheck.run(appContext, polledOnly = true)
      }
    }
  }
}

/** Runs each instant-notifications round, and brings the service back after a restart or an app update. */
class InstantMailRestartReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (!InstantMailService.isEnabled(context)) return
    if (intent.action == InstantMailService.ACTION_TICK) InstantMailService.tick(context)
    else InstantMailService.apply(context, true)
  }
}
