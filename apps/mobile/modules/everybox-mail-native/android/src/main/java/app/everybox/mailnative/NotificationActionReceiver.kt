package app.everybox.mailnative

import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PersistableBundle
import android.widget.Toast
import androidx.core.app.NotificationManagerCompat

/**
 * Handles direct notification actions without launching the React Native UI:
 * - 1-tap Copy 2FA Code (with Android 13+ EXTRA_IS_SENSITIVE masking)
 * - Dismiss notification
 */
class NotificationActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val action = intent.action ?: return
    val notificationId = intent.getIntExtra(EXTRA_NOTIFICATION_ID, 0)

    if (action == ACTION_COPY_OTP) {
      val code = intent.getStringExtra(EXTRA_OTP_CODE)?.replace(Regex("\\s+"), "") ?: return
      val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      if (clipboard != null) {
        val clip = ClipData.newPlainText("Verification code", code)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
          clip.description.extras = PersistableBundle().apply {
            putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true)
          }
        }
        clipboard.setPrimaryClip(clip)
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
          Toast.makeText(context, "Copied sign-in code", Toast.LENGTH_SHORT).show()
        }
      }
      if (notificationId != 0) {
        NotificationManagerCompat.from(context).cancel(notificationId)
      }
    }
  }

  companion object {
    const val ACTION_COPY_OTP = "app.everybox.mailnative.ACTION_COPY_OTP"
    const val EXTRA_OTP_CODE = "otp_code"
    const val EXTRA_NOTIFICATION_ID = "notification_id"
  }
}
