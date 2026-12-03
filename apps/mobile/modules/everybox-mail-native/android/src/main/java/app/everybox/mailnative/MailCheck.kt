package app.everybox.mailnative

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Runs the app's own mail check (the JS task "EveryBoxMailCheck") with or without a screen. The JS side
 * syncs, stores the mail and posts the notifications, so every account type is handled by one piece of code
 * whether the app is open, closed, or woken by the background schedule.
 */
internal object MailCheck {
  const val TASK_NAME = "EveryBoxMailCheck"
  const val LOG_TAG = "EveryBoxMail"
  private const val TIMEOUT_MS = 120_000L
  private val nextId = AtomicInteger(0)
  private val unfinished = ConcurrentHashMap<Int, () -> Unit>()
  private val main = Handler(Looper.getMainLooper())

  /**
   * The JS side calls this when a check is over. (React Native's own end-of-task signal did not arrive here:
   * every check ran to the time limit although its work was done in seconds.)
   */
  fun finished(checkId: Int) {
    val done = unfinished.remove(checkId) ?: return
    main.post(done)
  }

  /**
   * @param accountId check only this account
   * @param polledOnly check only accounts no server connection announces mail for (everything but IMAP)
   * @param onDone called on the main thread when the check has finished or timed out
   */
  fun run(context: Context, accountId: String? = null, polledOnly: Boolean = false, onDone: (() -> Unit)? = null) {
    val appContext = context.applicationContext
    val host = (appContext as ReactApplication).reactHost!!
    // A server announcement or an alarm wakes a sleeping phone only for an instant; this keeps it awake
    // until the check has finished (the time limit is the backstop if it never reports back)
    val awake = (appContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
      .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "everybox:mailcheck")
    awake.acquire(TIMEOUT_MS + 30_000)
    val scope = if (accountId != null) "one account" else if (polledOnly) "polled accounts" else "all accounts"
    val checkId = nextId.incrementAndGet()
    val startedAt = System.currentTimeMillis()
    unfinished[checkId] = {
      Log.i(LOG_TAG, "check $checkId finished after ${System.currentTimeMillis() - startedAt} ms")
      if (awake.isHeld) awake.release()
      onDone?.invoke()
    }
    main.postDelayed({ finished(checkId) }, TIMEOUT_MS)

    fun start(reactContext: ReactContext) {
      val data = Arguments.createMap()
      data.putInt("checkId", checkId)
      if (accountId != null) data.putString("accountId", accountId)
      data.putBoolean("polledOnly", polledOnly)
      HeadlessJsTaskContext.getInstance(reactContext).startTask(HeadlessJsTaskConfig(TASK_NAME, data, TIMEOUT_MS, true))
      Log.i(LOG_TAG, "check $checkId started ($scope)")
    }

    UiThreadUtil.runOnUiThread {
      val current = host.currentReactContext
      if (current != null) {
        start(current)
      } else {
        host.addReactInstanceEventListener(object : ReactInstanceEventListener {
          override fun onReactContextInitialized(context: ReactContext) {
            host.removeReactInstanceEventListener(this)
            start(context)
          }
        })
        host.start()
      }
    }
  }
}
