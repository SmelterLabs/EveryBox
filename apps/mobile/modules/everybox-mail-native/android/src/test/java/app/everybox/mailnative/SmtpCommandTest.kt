package app.everybox.mailnative

import jakarta.mail.Address
import jakarta.mail.Message
import jakarta.mail.Session
import jakarta.mail.internet.InternetAddress
import jakarta.mail.internet.MimeMessage
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.util.Collections
import java.util.Properties
import kotlin.concurrent.thread

class SmtpCommandTest {

  /** Sends one message to a local server and returns every line that server was sent. */
  private fun linesSentFor(recipient: Address): List<String> {
    val lines = Collections.synchronizedList(mutableListOf<String>())
    ServerSocket(0, 1, InetAddress.getLoopbackAddress()).use { server ->
      val serving = thread {
        runCatching {
          server.accept().use { socket ->
            val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
            val output = socket.getOutputStream()
            fun say(text: String) {
              output.write("$text\r\n".toByteArray())
              output.flush()
            }
            say("220 test")
            var inData = false
            while (true) {
              val line = input.readLine() ?: break
              lines.add(line)
              if (inData) {
                if (line == ".") {
                  inData = false
                  say("250 ok")
                }
              } else if (line.startsWith("DATA")) {
                inData = true
                say("354 go")
              } else {
                say(if (line.startsWith("QUIT")) "221 bye" else "250 ok")
              }
            }
          }
        }
      }
      val props = Properties()
      props["mail.smtp.timeout"] = "5000"
      val session = Session.getInstance(props)
      val mime = MimeMessage(session)
      mime.setFrom(InternetAddress("me@example.com"))
      mime.setRecipient(Message.RecipientType.TO, InternetAddress("friend@example.com"))
      mime.setText("hello")
      runCatching {
        session.getTransport("smtp").use {
          it.connect("127.0.0.1", server.localPort, null, null)
          it.sendMessage(mime, arrayOf(recipient))
        }
      }
      serving.join(5_000)
    }
    return lines
  }

  @Test
  fun aLetterOutsideAsciiInAnAddressNeverBecomesACommand() {
    // The low bytes of U+010D U+010A are CR LF, and of U+0120 a space
    val hostile = InternetAddress().apply { address = "a\u010d\u010aRCPT\u0120TO:hidden@example.org" }
    val lines = linesSentFor(hostile)
    assertTrue(lines.toString(), lines.any { it.startsWith("MAIL FROM") })
    assertEquals(lines.toString(), 0, lines.count { it.startsWith("RCPT TO:hidden") })
  }

  @Test
  fun onlyOnePlainAddressIsARecipient() {
    assertEquals("o'brien+news@mail.example.com", plainRecipient(" o'brien+news@mail.example.com ").address)
    assertEquals("me@xn--bcher-kva.example", plainRecipient("me@xn--bcher-kva.example").address)
    for (bad in listOf(
      "a\u010d\u010aDATA@example.com", "a@ex\u010aample.com", "a@example.com\r\nRCPT TO:<b@example.com>", "a b@example.com",
      "a@example.com, b@example.com", "Dana <dana@example.com>", "a@b@example.com", "plain", "a@", ""
    )) {
      assertTrue(bad, runCatching { plainRecipient(bad) }.exceptionOrNull() is IllegalArgumentException)
    }
  }

  @Test
  fun onlyPlainMessageIdsAreWrittenIntoHeaders() {
    assertEquals("<a@example.com> <b@example.com>", plainMessageIds(" <a@example.com> <b@example.com> "))
    for (bad in listOf(null, "", "junk", "<a@example.com>\r\nBcc: x@example.org", "<a\u010d\u010aBcc:x@example.org>", "<a b@example.com>")) {
      assertEquals(null, plainMessageIds(bad))
    }
  }
}
