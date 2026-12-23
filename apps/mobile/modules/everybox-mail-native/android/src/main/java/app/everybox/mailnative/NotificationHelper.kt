package app.everybox.mailnative

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

// Any sender can mail a code under any display name, so the title of a sign-in code names the sending
// domain and nothing the sender wrote. A long domain keeps its end, the part that says whose it is.
internal fun signInCodeTitle(senderEmail: String): String {
  val domain = senderEmail.substringAfterLast("@", "").trim().lowercase()
  return when {
    domain.isEmpty() -> "Sign-in code"
    domain.length > 30 -> "Sign-in code from …${domain.takeLast(29)}"
    else -> "Sign-in code from $domain"
  }
}

internal class NotificationHelper(context: Context) {
  private val appContext = context.applicationContext

  fun ensureChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = appContext.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

    val people = NotificationChannel(
      CHANNEL_PEOPLE,
      "People Mail",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Direct conversations from real people"
    }

    val otp = NotificationChannel(
      CHANNEL_2FA,
      "Sign-In & 2FA Codes",
      NotificationManager.IMPORTANCE_HIGH
    ).apply {
      description = "Verification codes with 1-tap copy"
      lockscreenVisibility = Notification.VISIBILITY_PRIVATE
    }

    val updates = NotificationChannel(
      CHANNEL_UPDATES,
      "Updates & Newsletters",
      NotificationManager.IMPORTANCE_LOW
    ).apply {
      description = "Receipts, automated alerts, and newsletters"
    }

    val instant = NotificationChannel(
      CHANNEL_INSTANT,
      "Instant notifications running",
      NotificationManager.IMPORTANCE_MIN
    ).apply {
      description = "Shown while EveryBox keeps a connection open for new mail"
      setShowBadge(false)
    }

    nm.createNotificationChannels(listOf(people, otp, updates, instant))
  }

  fun hasPermission(): Boolean {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
    return ContextCompat.checkSelfPermission(
      appContext,
      Manifest.permission.POST_NOTIFICATIONS
    ) == PackageManager.PERMISSION_GRANTED
  }

  fun showMailNotification(
    id: Int,
    senderName: String,
    subject: String,
    snippet: String,
    accountName: String,
    category: String,
    signInCode: String?,
    senderEmail: String = "",
    threadId: String? = null
  ): Boolean {
    ensureChannels()
    if (!hasPermission()) return false

    val channelId = when {
      !signInCode.isNullOrBlank() -> CHANNEL_2FA
      category == "updates" -> CHANNEL_UPDATES
      else -> CHANNEL_PEOPLE
    }

    // A tap opens the inbox with the conversation on top of it, so Back leads somewhere (the inbox screen
    // reads "thread"; "n" tells one tap from the next), or just the app when no conversation is named
    val launchIntent = if (threadId.isNullOrBlank()) {
      appContext.packageManager.getLaunchIntentForPackage(appContext.packageName)
    } else {
      Intent(Intent.ACTION_VIEW, Uri.parse("everybox:///?thread=${Uri.encode(threadId)}&n=${System.currentTimeMillis()}"))
        .setPackage(appContext.packageName)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    val contentPi = if (launchIntent != null) {
      PendingIntent.getActivity(
        appContext,
        id,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    } else {
      null
    }

    val title = if (!signInCode.isNullOrBlank()) signInCodeTitle(senderEmail) else senderName
    val message = if (snippet.isNotBlank()) "$subject — $snippet" else subject
    val body = if (!signInCode.isNullOrBlank()) "Code $signInCode\n$senderName: $message" else message

    // The lock screen shows only this redacted version; the code and the mail text need an unlocked device
    val publicVersion = NotificationCompat.Builder(appContext, channelId)
      .setSmallIcon(android.R.drawable.ic_dialog_email)
      .setContentTitle(if (!signInCode.isNullOrBlank()) "New sign-in code" else "New email")
      .build()

    val builder = NotificationCompat.Builder(appContext, channelId)
      .setSmallIcon(android.R.drawable.ic_dialog_email)
      .setContentTitle(title)
      .setContentText(body)
      .setSubText(accountName)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(publicVersion)
      .setPriority(
        if (channelId == CHANNEL_UPDATES) NotificationCompat.PRIORITY_LOW
        else NotificationCompat.PRIORITY_HIGH
      )

    if (contentPi != null) {
      builder.setContentIntent(contentPi)
    }

    if (!signInCode.isNullOrBlank()) {
      val copyIntent = Intent(appContext, NotificationActionReceiver::class.java).apply {
        action = NotificationActionReceiver.ACTION_COPY_OTP
        putExtra(NotificationActionReceiver.EXTRA_OTP_CODE, signInCode)
        putExtra(NotificationActionReceiver.EXTRA_NOTIFICATION_ID, id)
      }
      val copyPi = PendingIntent.getBroadcast(
        appContext,
        id + 10_000,
        copyIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
      builder.addAction(
        android.R.drawable.ic_menu_edit,
        "Copy code",
        copyPi
      )
    }

    NotificationManagerCompat.from(appContext).notify(id, builder.build())
    return true
  }

  companion object {
    const val CHANNEL_PEOPLE = "mail_people"
    const val CHANNEL_2FA = "mail_2fa"
    const val CHANNEL_UPDATES = "mail_updates"
    const val CHANNEL_INSTANT = "mail_instant"
  }
}
