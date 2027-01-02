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

  private fun multipart(parts: List<String>): MimeMessage {
    val body = parts.joinToString("") { "--b0undary\r\n$it\r\n" } + "--b0undary--\r\n"
    return message("From: sender@example.com\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b0undary", body)
  }

  @Test
  fun aMessageOfVeryManyPartsIsReadOnlyInPart() {
    val file = "Content-Type: image/png; name=a.png\r\nContent-Disposition: attachment; filename=a.png\r\n\r\nx"
    val files = parse(multipart(List(5_000) { file }))["attachments"] as List<*>
    assertTrue("${files.size} attachments", files.size in 500..1_000)

    // Each text part costs a request to the server, whether or not it holds any text
    val words = parse(multipart(List(5_000) { "Content-Type: text/plain\r\n\r\nword" }))["bodyText"] as String
    assertTrue("${words.lines().size} text parts", words.lines().size in 10..50)
  }

  @Test
  fun mailCountsAsMineOnlyWhereTheServerFiledIt() {
    val mine = "From: Me <me@example.com>\r\nMessage-ID: <a@example.com>"
    fun isSelf(role: String, headers: String) =
      ImapSmtpEngine().parseMessage(message(headers, "hi"), role, role, 1L, "me@example.com")["isSelf"]
    assertEquals(false, isSelf("inbox", mine))
    assertEquals(false, isSelf("junk", mine))
    assertEquals(true, isSelf("sent", mine))
    assertEquals(true, isSelf("sent", "From: alias@example.com"))
    assertEquals(true, isSelf("archive", mine))
    assertEquals(true, isSelf("drafts", mine))
    // A copy filed elsewhere that was delivered from outside is not mine, whatever From says
    for (delivered in listOf("Delivered-To: me@example.com", "Return-Path: <x@example.org>", "Authentication-Results: mx.example.com; spf=fail")) {
      assertEquals(false, isSelf("archive", "$delivered\r\n$mine"))
    }
  }

  @Test
  fun aMessageCarriesWhatItsMailServerSaysOfTheSenderInOrder() {
    val headers = "Authentication-Results: mx.example.com;\r\n dkim=pass header.d=example.com\r\nX-Other: 1\r\nReceived: from a by b\r\n" +
      "Authentication-Results: forged; dmarc=pass\r\nFrom: a@example.com"
    assertEquals(
      "Authentication-Results: mx.example.com;  dkim=pass header.d=example.com\nReceived: x\nAuthentication-Results: forged; dmarc=pass",
      parse(message(headers, "hi"))["senderCheckHeaders"]
    )
    assertEquals("", parse(message("From: a@example.com", "hi"))["senderCheckHeaders"])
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

  @Test
  fun referencedSmallInlinePictureIsInlinedAndNotDuplicatedAsAttachment() {
    val msg = multipart(
      listOf(
        "Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hi <img src=\"cid:logo@example.com\"></p>",
        "Content-Type: image/png; name=logo.png\r\nContent-Disposition: inline; filename=logo.png\r\nContent-ID: <logo@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo="
      )
    )
    val parsed = parse(msg)
    val html = parsed["bodyHtml"] as String
    val attachments = parsed["attachments"] as List<*>
    assertTrue(html.contains("data:image/png;base64,iVBORw0KGgo="))
    assertTrue(!html.contains("cid:logo@example.com"))
    assertEquals(0, attachments.size)
  }

  @Test
  fun oversizedNamedInlinePictureFallsBackToAttachment() {
    val bigPayload = "A".repeat(1_050_000)
    val msg = multipart(
      listOf(
        "Content-Type: text/html; charset=utf-8\r\n\r\n<p><img src=\"cid:huge@example.com\"></p>",
        "Content-Type: image/png; name=huge.png\r\nContent-Disposition: inline; filename=huge.png\r\nContent-ID: <huge@example.com>\r\n\r\n$bigPayload"
      )
    )
    val parsed = parse(msg)
    val html = parsed["bodyHtml"] as String
    @Suppress("UNCHECKED_CAST")
    val attachments = parsed["attachments"] as List<Map<String, Any?>>
    assertTrue(html.contains("cid:huge@example.com"))
    assertEquals(1, attachments.size)
    assertEquals("huge.png", attachments[0]["filename"])
    assertEquals("image/png", attachments[0]["contentType"])
  }

  @Test
  fun unreferencedNamedInlinePictureIsListedAsAttachment() {
    val msg = multipart(
      listOf(
        "Content-Type: text/html; charset=utf-8\r\n\r\n<p>Hello without image reference</p>",
        "Content-Type: image/jpeg; name=photo.jpg\r\nContent-Disposition: inline; filename=photo.jpg\r\nContent-ID: <unused@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\n/9j/4AAQ"
      )
    )
    val parsed = parse(msg)
    @Suppress("UNCHECKED_CAST")
    val attachments = parsed["attachments"] as List<Map<String, Any?>>
    assertEquals(1, attachments.size)
    assertEquals("photo.jpg", attachments[0]["filename"])
    assertEquals("image/jpeg", attachments[0]["contentType"])
  }

  @Test
  fun plainTextEmailKeepsNamedContentIdPictureAsAttachment() {
    val msg = multipart(
      listOf(
        "Content-Type: text/plain; charset=utf-8\r\n\r\nPlain text only",
        "Content-Type: image/png; name=diagram.png\r\nContent-ID: <diagram@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo="
      )
    )
    val parsed = parse(msg)
    @Suppress("UNCHECKED_CAST")
    val attachments = parsed["attachments"] as List<Map<String, Any?>>
    assertEquals("", parsed["bodyHtml"])
    assertEquals(1, attachments.size)
    assertEquals("diagram.png", attachments[0]["filename"])
    assertEquals("image/png", attachments[0]["contentType"])
  }

  @Test
  fun duplicateContentIdNamedPictureRemainsInAttachments() {
    val msg = multipart(
      listOf(
        "Content-Type: text/html; charset=utf-8\r\n\r\n<p><img src=\"cid:dup@example.com\"></p>",
        "Content-Type: image/png; name=first.png\r\nContent-Disposition: inline; filename=first.png\r\nContent-ID: <dup@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=",
        "Content-Type: image/png; name=second.png\r\nContent-Disposition: inline; filename=second.png\r\nContent-ID: <dup@example.com>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo="
      )
    )
    val parsed = parse(msg)
    val html = parsed["bodyHtml"] as String
    @Suppress("UNCHECKED_CAST")
    val attachments = parsed["attachments"] as List<Map<String, Any?>>
    assertTrue(html.contains("data:image/png;base64,iVBORw0KGgo="))
    assertEquals(1, attachments.size)
    assertEquals("second.png", attachments[0]["filename"])
  }
}
