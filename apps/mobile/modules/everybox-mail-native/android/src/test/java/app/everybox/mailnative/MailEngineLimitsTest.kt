package app.everybox.mailnative

import jakarta.mail.Session
import jakarta.mail.internet.InternetHeaders
import jakarta.mail.internet.MimeBodyPart
import jakarta.mail.internet.MimeMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.util.Properties

class MailEngineLimitsTest {

  private val session = Session.getInstance(Properties())

  // Counts calls to the content getter, which loads a whole part into memory
  private var wholeContentReads = 0

  private fun message(headers: String, body: String): MimeMessage {
    val raw = (headers.trimEnd() + "\r\n\r\n" + body).toByteArray(Charsets.ISO_8859_1)
    return object : MimeMessage(session, ByteArrayInputStream(raw)) {
      override fun getContent(): Any {
        wholeContentReads++
        return super.getContent()
      }
    }
  }

  private fun parse(msg: MimeMessage) = ImapSmtpEngine().parseMessage(msg, "inbox", "INBOX", 1234L, "me@example.com")

  private fun timed(block: () -> Unit): Long {
    val start = System.nanoTime()
    block()
    return (System.nanoTime() - start) / 1_000_000
  }

  @Test
  fun htmlBodyBecomesReadableText() {
    val html = "<html><head><style type=\"text/css\">p { color: red }</style></head><body>" +
      "<p>Hello&nbsp;there</p><p>Tom &amp; Jerry &lt;3</p>Line<br/>Next<script>track()</script>" +
      "<div>A  \t B</div><h2>End</h2></body></html>"
    assertEquals("Hello there\n Tom & Jerry <3\nLine\nNext A B\n End", stripHtmlToText(html))
  }

  @Test
  fun unclosedTagsAndEntitiesStayAsText() {
    assertEquals("a < b and c", stripHtmlToText("a < b and c"))
    assertEquals("x <> y", stripHtmlToText("x <> y"))
    assertEquals("&amp;lt; stays &lt;", stripHtmlToText("&amp;amp;lt; stays &amp;lt;"))
    assertEquals("kept text", stripHtmlToText("<style>kept text"))
    assertEquals("one\n\ntwo", stripHtmlToText("one<br><br><br><br>two"))
  }

  @Test
  fun hostileHtmlFinishesQuickly() {
    val bodies = listOf(
      "<".repeat(2_000_000),
      "<style".repeat(350_000),
      "<script>".repeat(250_000),
      "<a href=x>".repeat(200_000),
      "<p class=\"" + "x".repeat(2_000_000)
    )
    for (body in bodies) {
      var text = ""
      val ms = timed { text = stripHtmlToText(body) }
      assertTrue("took $ms ms on ${body.take(12)}", ms < 2_000)
      assertTrue(text.length <= 150_000)
    }
  }

  @Test
  fun partReadingStopsAtTheLimit() {
    var served = 0L
    val endless = object : InputStream() {
      override fun read(): Int {
        served++
        return 'a'.code
      }
    }
    val part = object : MimeBodyPart() {
      override fun getInputStream(): InputStream = endless
      override fun getContentType() = "text/plain; charset=us-ascii"
    }
    val text = readPartText(part, 1_000)
    assertEquals(1_000, text.length)
    assertTrue("read $served bytes", served < 64 * 1024)
  }

  @Test
  fun partIsDecodedInItsOwnCharset() {
    val headers = InternetHeaders()
    headers.addHeader("Content-Type", "text/plain; charset=ISO-8859-1")
    val latin = MimeBodyPart(headers, "caf\u00e9 cr\u00e8me".toByteArray(Charsets.ISO_8859_1))
    assertEquals("caf\u00e9 cr\u00e8me", readPartText(latin, 100))

    val unknown = object : MimeBodyPart() {
      override fun getInputStream(): InputStream = ByteArrayInputStream("na\u00efve".toByteArray(Charsets.UTF_8))
      override fun getContentType() = "text/plain; charset=x-not-a-charset"
    }
    assertEquals("na\u00efve", readPartText(unknown, 100))
  }

  @Test
  fun hugePlainTextPartIsCapped() {
    val msg = message(
      "From: sender@example.com\r\nMessage-ID: <big@example.com>\r\nContent-Type: text/plain; charset=utf-8",
      "word ".repeat(1_000_000)
    )
    val parsed = parse(msg)
    assertEquals(0, wholeContentReads)
    assertTrue((parsed["bodyText"] as String).length <= 50_000)
    assertTrue((parsed["bodyText"] as String).startsWith("word word"))
  }

  @Test
  fun hostileHtmlOnlyMessageIsCappedAndQuick() {
    val msg = message(
      "From: sender@example.com\r\nMessage-ID: <html@example.com>\r\nContent-Type: text/html; charset=utf-8",
      "<".repeat(3_000_000)
    )
    var parsed: Map<String, Any?> = emptyMap()
    val ms = timed { parsed = parse(msg) }
    assertTrue("took $ms ms", ms < 3_000)
    assertEquals(0, wholeContentReads)
    assertEquals(150_000, (parsed["bodyHtml"] as String).length)
    assertTrue((parsed["bodyText"] as String).length <= 50_000)
  }

  @Test
  fun textPartsShareOneBudget() {
    val boundary = "b0undary"
    val part = "x".repeat(40_000)
    val msg = MimeMessage(
      session,
      ByteArrayInputStream(
        ("From: sender@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=$boundary\r\n\r\n" +
          "--$boundary\r\nContent-Type: text/plain\r\n\r\n$part\r\n" +
          "--$boundary\r\nContent-Type: text/plain\r\n\r\n$part\r\n" +
          "--$boundary--\r\n").toByteArray(Charsets.US_ASCII)
      )
    )
    val body = parse(msg)["bodyText"] as String
    assertEquals(50_000, body.length)
  }

  @Test
  fun messageWithoutMessageIdGetsNone() {
    val missing = parse(message("From: sender@example.com\r\nSubject: Ping", "hello"))
    assertTrue(missing.containsKey("messageId"))
    assertNull(missing["messageId"])

    val blank = parse(message("From: sender@example.com\r\nMessage-ID:   ", "hello"))
    assertNull(blank["messageId"])

    val present = parse(message("From: sender@example.com\r\nMessage-ID: <real@example.com>", "hello"))
    assertEquals("<real@example.com>", present["messageId"])
    assertEquals("hello", present["bodyText"])
  }
}
