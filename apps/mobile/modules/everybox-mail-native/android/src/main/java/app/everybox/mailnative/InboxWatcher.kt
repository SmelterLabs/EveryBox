package app.everybox.mailnative

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.os.Handler
import android.os.Looper
import android.util.Log
import jakarta.mail.Folder
import jakarta.mail.Store
import jakarta.mail.event.MessageChangedEvent
import jakarta.mail.event.MessageChangedListener
import jakarta.mail.event.MessageCountAdapter
import jakarta.mail.event.MessageCountEvent
import org.eclipse.angus.mail.imap.IMAPFolder
import org.eclipse.angus.mail.imap.IMAPStore
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Keeps one connection per IMAP account open on the Inbox (IMAP IDLE) and runs a mail check for that account
 * the moment the server announces a message. It runs while someone holds it: the app while it is on screen,
 * and the instant-notifications service while that is switched on.
 */
internal object InboxWatcher {
  private val holders = mutableSetOf<String>()
  private val watches = mutableMapOf<String, Watch>()
  private var networkCallback: ConnectivityManager.NetworkCallback? = null
  private var network: Network? = null

  @Synchronized
  fun isAppInForeground(): Boolean = "app" in holders

  @Synchronized
  fun hold(context: Context, holder: String) {
    holders += holder
    refresh(context)
  }

  @Synchronized
  fun release(context: Context, holder: String) {
    holders -= holder
    refresh(context)
  }

  /** Brings the open connections in line with who holds the watcher and which IMAP accounts are stored. */
  @Synchronized
  fun refresh(context: Context) {
    val appContext = context.applicationContext
    val wanted = if (holders.isEmpty()) emptyMap() else BackgroundSyncWorker.storedImapAccounts(appContext)
    for ((id, watch) in watches.toMap()) {
      if (wanted[id] == watch.cfg) continue
      watch.shutdown()
      watches.remove(id)
    }
    for ((id, cfg) in wanted) {
      if (id in watches) continue
      watches[id] = Watch(cfg) { MailCheck.run(appContext, accountId = id) }.also { it.start() }
    }

    val connectivity = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    if (watches.isNotEmpty() && networkCallback == null) {
      // A connection opened on Wi-Fi is dead after a move to mobile data, with nothing to say so: reconnect.
      val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = networkIs(network)
      }
      connectivity.registerDefaultNetworkCallback(callback)
      networkCallback = callback
    } else if (watches.isEmpty()) {
      networkCallback?.let { connectivity.unregisterNetworkCallback(it) }
      networkCallback = null
      network = null
    }
  }

  @Synchronized
  private fun networkIs(now: Network) {
    val changed = network != null && network != now
    network = now
    if (changed) for (watch in watches.values) watch.reconnect()
  }

  /** Asks each open connection for a sign of life and replaces any that does not answer. */
  @Synchronized
  fun checkConnections() {
    for (watch in watches.values) watch.check()
  }

  private class Watch(val cfg: ImapAccountConfig, val onNewMail: () -> Unit) : Thread("everybox-inbox-watch") {
    @Volatile private var stopped = false
    @Volatile private var store: Store? = null
    @Volatile private var inbox: IMAPFolder? = null
    @Volatile private var askedToReconnect = false
    private val debounceHandler = Handler(Looper.getMainLooper())
    private val debounceLock = Any()
    private var pendingReason: String? = null
    private val debouncedNotify = Runnable {
      val reason = synchronized(debounceLock) {
        val current = pendingReason
        pendingReason = null
        current
      }
      if (!stopped && reason != null) {
        Log.i(MailCheck.LOG_TAG, "inbox watcher: $reason")
        onNewMail()
      }
    }

    private fun scheduleChangeNotify(reason: String, delayMs: Long = 1_500L) {
      synchronized(debounceLock) {
        if (stopped) return
        pendingReason = reason
        debounceHandler.removeCallbacks(debouncedNotify)
        debounceHandler.postDelayed(debouncedNotify, delayMs)
      }
    }

    private fun notifyImmediately(reason: String) {
      synchronized(debounceLock) {
        pendingReason = null
        debounceHandler.removeCallbacks(debouncedNotify)
      }
      if (!stopped) {
        Log.i(MailCheck.LOG_TAG, "inbox watcher: $reason")
        onNewMail()
      }
    }

    override fun run() {
      val engine = ImapSmtpEngine()
      var failures = 0
      // The next UID the Inbox will hand out. If it moved while no connection was open, mail arrived unannounced.
      var uidNext = -1L
      while (!stopped) {
        val openedAt = System.currentTimeMillis()
        try {
          // A quiet line is normal while waiting. The read gives up after 9 minutes, and reconnecting then
          // keeps the connection younger than the 30 minutes servers allow an IDLE to last.
          val opened = engine.openImapStore(cfg, readTimeoutMs = 9 * 60_000)
          store = opened
          val folder = opened.getFolder("INBOX") as IMAPFolder
          folder.open(Folder.READ_ONLY)
          val next = folder.uidNext
          if (uidNext != -1L && next != uidNext) onNewMail()
          uidNext = next
          folder.addMessageCountListener(object : MessageCountAdapter() {
            override fun messagesAdded(e: MessageCountEvent) {
              notifyImmediately("the server announced new mail")
            }

            override fun messagesRemoved(e: MessageCountEvent) {
              scheduleChangeNotify("messages removed from inbox", 1_000L)
            }
          })
          folder.addMessageChangedListener(MessageChangedListener { e ->
            if (e.messageChangeType == MessageChangedEvent.FLAGS_CHANGED) {
              scheduleChangeNotify("message flags changed in inbox", 1_500L)
            }
          })
          inbox = folder
          Log.i(MailCheck.LOG_TAG, "inbox watcher: connected")
          val canIdle = (opened as IMAPStore).hasCapability("IDLE")
          while (!stopped && folder.isOpen) {
            if (canIdle) {
              folder.idle(true)
            } else {
              sleep(60_000)
              folder.messageCount
            }
          }
        } catch (_: Throwable) {
          // Dropped, timed out, refused or interrupted: close and decide below whether to wait before reopening
        }
        inbox = null
        closeQuietly(store)
        store = null
        if (stopped) return
        failures = if (askedToReconnect || System.currentTimeMillis() - openedAt > 60_000) 0 else failures + 1
        askedToReconnect = false
        if (failures > 0) {
          try { sleep(minOf(5 * 60_000L, 5_000L shl minOf(failures, 6))) } catch (_: InterruptedException) {}
        }
      }
    }

    // Closing says goodbye to the server, which can hang on a dead line: never wait for it
    private fun closeQuietly(open: Store?) {
      if (open == null) return
      Thread { try { open.close() } catch (_: Throwable) {} }.start()
    }

    /** Drops the connection so the loop opens a new one straight away. */
    fun reconnect() {
      val folder = inbox ?: return
      askedToReconnect = true
      Thread { try { folder.forceClose() } catch (_: Throwable) {} }.start()
    }

    /** A dead connection says nothing by itself: ask the server a question and reconnect if 20 seconds pass. */
    fun check() {
      val folder = inbox ?: return
      Thread {
        val answered = AtomicBoolean(false)
        val asking = Thread { try { folder.messageCount; answered.set(true) } catch (_: Throwable) {} }
        asking.start()
        asking.join(20_000)
        if (!answered.get() && inbox === folder) {
          Log.i(MailCheck.LOG_TAG, "inbox watcher: no answer, reconnecting")
          reconnect()
        }
      }.start()
    }

    fun shutdown() {
      stopped = true
      synchronized(debounceLock) {
        pendingReason = null
        debounceHandler.removeCallbacks(debouncedNotify)
      }
      interrupt()
      reconnect()
    }
  }
}
