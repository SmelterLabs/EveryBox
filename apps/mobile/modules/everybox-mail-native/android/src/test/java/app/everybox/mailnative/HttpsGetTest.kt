package app.everybox.mailnative

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream

class HttpsGetTest {

  private val later = System.nanoTime() + 60_000_000_000L

  private fun fails(block: () -> Unit): Boolean =
    try {
      block()
      false
    } catch (e: IOException) {
      true
    }

  @Test
  fun requestNeverFollowsRedirectsAndHasTimeouts() {
    val connection = openHttpsGet("https://calendar.example.invalid/feed.ics", 15_000)
    assertFalse(connection.instanceFollowRedirects)
    assertEquals("GET", connection.requestMethod)
    assertEquals(15_000, connection.connectTimeout)
    assertEquals(15_000, connection.readTimeout)
  }

  @Test
  fun plainHttpCannotBeOpened() {
    assertTrue(
      try {
        openHttpsGet("http://calendar.example.invalid/feed.ics", 15_000)
        false
      } catch (e: ClassCastException) {
        true
      }
    )
  }

  @Test
  fun bodyWithinTheCapIsReadWhole() {
    val text = "BEGIN:VCALENDAR\r\n".repeat(100)
    assertEquals(text, String(readBounded(ByteArrayInputStream(text.toByteArray()), text.length, later)))
  }

  @Test
  fun endlessBodyStopsJustPastTheCap() {
    var served = 0L
    val endless = object : InputStream() {
      override fun read(): Int = 'x'.code.also { served++ }
      override fun read(b: ByteArray, off: Int, len: Int): Int {
        b.fill('x'.code.toByte(), off, off + len)
        served += len
        return len
      }
    }
    assertTrue(fails { readBounded(endless, 1_000_000, later) })
    assertTrue(served <= 1_000_001L)
  }

  @Test
  fun slowBodyStopsAtTheDeadline() {
    val drip = object : InputStream() {
      override fun read(): Int = 'x'.code
      override fun read(b: ByteArray, off: Int, len: Int): Int {
        Thread.sleep(20)
        b[off] = 'x'.code.toByte()
        return 1
      }
    }
    val started = System.nanoTime()
    assertTrue(fails { readBounded(drip, 1_000_000, started + 200_000_000L) })
    assertTrue(System.nanoTime() - started < 2_000_000_000L)
  }
}
