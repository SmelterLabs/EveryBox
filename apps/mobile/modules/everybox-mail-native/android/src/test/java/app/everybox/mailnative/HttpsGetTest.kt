package app.everybox.mailnative

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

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

  /** Runs `talk` for every connection to a local server while `use` is given its port. */
  private fun <T> withServer(talk: (Socket) -> Unit, use: (Int) -> T): T =
    ServerSocket(0, 5, InetAddress.getLoopbackAddress()).use { server ->
      thread(isDaemon = true) {
        while (!server.isClosed) {
          val socket = runCatching { server.accept() }.getOrNull() ?: break
          thread(isDaemon = true) { runCatching { socket.use(talk) } }
        }
      }
      use(server.localPort)
    }

  private fun readRequest(socket: Socket): String {
    val input = socket.getInputStream()
    val head = StringBuilder()
    while (!head.endsWith("\r\n\r\n")) head.append(input.read().toChar())
    val length = Regex("(?i)content-length: (\\d+)").find(head)?.groupValues?.get(1)?.toInt() ?: 0
    repeat(length) { head.append(input.read().toChar()) }
    return head.toString()
  }

  private fun answer(socket: Socket, status: String, headers: String, body: ByteArray) {
    socket.getOutputStream().apply {
      write("HTTP/1.1 $status\r\n${headers}Content-Length: ${body.size}\r\n\r\n".toByteArray())
      write(body)
      flush()
    }
  }

  private val drip = { socket: Socket, first: ByteArray ->
    val out = socket.getOutputStream()
    out.write(first)
    repeat(200) {
      out.write('a'.code)
      out.flush()
      Thread.sleep(50)
    }
  }

  @Test
  fun aServerThatDripsItsHandshakeIsGivenUpAtTheDeadline() {
    // The start of a TLS record that says 16,000 bytes follow
    withServer({ drip(it, byteArrayOf(0x16, 3, 3, 0x3e, 0x80.toByte())) }) { port ->
      val started = System.nanoTime()
      assertTrue(fails { httpsGetWithoutRedirects("https://127.0.0.1:$port/feed.ics", 1000, 1_000, false) })
      assertTrue(System.nanoTime() - started < 4_000_000_000L)
    }
  }

  @Test
  fun aPrivateServerIsRefusedBeforeAnythingIsSentToIt() {
    val received = AtomicInteger(0)
    withServer({ if (it.getInputStream().read() >= 0) received.incrementAndGet() }) { port ->
      assertTrue(fails { httpsGetWithoutRedirects("https://127.0.0.1:$port/", 1000, 2_000, true) })
      Thread.sleep(200)
      assertEquals(0, received.get())
      assertTrue(fails { httpsGetWithoutRedirects("https://127.0.0.1:$port/", 1000, 2_000, false) })
      Thread.sleep(200)
      assertEquals(1, received.get())
    }
  }

  @Test
  fun privateAddressesAreToldFromPublicOnes() {
    for (ip in listOf(
      "127.0.0.1", "0.0.0.0", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.100.1.1", "::1", "::", "fe80::1",
      "fd00::1", "::ffff:10.0.0.5", "64:ff9b::a00:5", "2002:c0a8:101::1", "::10.0.0.1"
    )) assertTrue(ip, isPrivateAddress(InetAddress.getByName(ip)))
    for (ip in listOf("93.184.216.34", "100.128.0.1", "172.32.0.1", "2606:2800:220:1::1", "64:ff9b::5db8:d822", "2002:5db8:d822::1")) {
      assertFalse(ip, isPrivateAddress(InetAddress.getByName(ip)))
    }
  }

  @Test
  fun postCarriesTheBodyOnceAndReturnsTheAnswer() {
    val requests = AtomicInteger(0)
    var seen = ""
    withServer({
      seen = readRequest(it)
      requests.incrementAndGet()
      answer(it, "200 OK", "", "{\"ok\":\"\u00e9\"}".toByteArray())
    }) { port ->
      val reply = postJson("http://127.0.0.1:$port/api/companion", "{\"a\":1}", 1_000, 5_000, 1000)
      assertEquals(mapOf("connected" to true, "status" to 200, "body" to "{\"ok\":\"\u00e9\"}"), reply)
      assertTrue(seen, seen.startsWith("POST /api/companion ") && seen.endsWith("{\"a\":1}"))
      assertEquals(1, requests.get())
    }
    // An error answer has a body too
    withServer({ readRequest(it); answer(it, "429 Too Many", "", "busy".toByteArray()) }) { port ->
      assertEquals(mapOf("connected" to true, "status" to 429, "body" to "busy"), postJson("http://127.0.0.1:$port/", "{}", 1_000, 5_000, 1000))
    }
  }

  @Test
  fun postFollowsNoRedirectAndNeverRepeatsARequest() {
    val elsewhere = AtomicInteger(0)
    withServer({ elsewhere.incrementAndGet() }) { other ->
      for (status in listOf("302 Found", "307 Temporary Redirect", "308 Permanent Redirect")) {
        withServer({ readRequest(it); answer(it, status, "Location: http://127.0.0.1:$other/\r\n", ByteArray(0)) }) { port ->
          assertEquals(status.take(3).toInt(), postJson("http://127.0.0.1:$port/", "{}", 1_000, 5_000, 1000)["status"])
        }
      }
    }
    assertEquals(0, elsewhere.get())

    val requests = AtomicInteger(0)
    withServer({ readRequest(it); requests.incrementAndGet() }) { port ->
      assertEquals(mapOf("connected" to true, "status" to 0, "body" to ""), postJson("http://127.0.0.1:$port/", "{}", 1_000, 3_000, 1000))
    }
    assertEquals(1, requests.get())
  }

  @Test
  fun aPostThatIsCancelledHangsUpAtOnce() {
    val asked = CountDownLatch(1)
    val hungUp = CountDownLatch(1)
    withServer({
      readRequest(it)
      asked.countDown()
      // The computer waits for its person and hears only that the phone has gone
      if (runCatching { it.getInputStream().read() }.getOrDefault(-1) < 0) hungUp.countDown()
    }) { port ->
      val started = System.nanoTime()
      thread { asked.await(); cancelPost("other"); cancelPost("mine") }
      assertEquals(
        mapOf("connected" to true, "status" to 0, "body" to ""),
        postJson("http://127.0.0.1:$port/", "{}", 1_000, 20_000, 1000, "mine")
      )
      assertTrue(hungUp.await(3, TimeUnit.SECONDS))
      assertTrue(System.nanoTime() - started < 5_000_000_000L)
    }
  }

  @Test
  fun postStopsAtTheSizeAndTimeLimitsAndTellsAnAbsentServerApart() {
    withServer({ readRequest(it); answer(it, "200 OK", "", ByteArray(5_000_000)) }) { port ->
      assertEquals(0, postJson("http://127.0.0.1:$port/", "{}", 1_000, 5_000, 1_000_000)["status"])
    }
    withServer({ readRequest(it); drip(it, "HTTP/1.1 200 OK\r\nX-A: ".toByteArray()) }) { port ->
      val started = System.nanoTime()
      assertEquals(mapOf("connected" to true, "status" to 0, "body" to ""), postJson("http://127.0.0.1:$port/", "{}", 1_000, 1_000, 1000))
      assertTrue(System.nanoTime() - started < 4_000_000_000L)
    }
    val closed = ServerSocket(0).use { it.localPort }
    assertEquals(mapOf("connected" to false, "status" to 0, "body" to ""), postJson("http://127.0.0.1:$closed/", "{}", 1_000, 5_000, 1000))
  }

  @Test
  fun postJsonAllowsHttpsAndPrivateOrTailscaleHttp() {
    val privateResolver: (String) -> Array<InetAddress> = { host ->
      when (host) {
        "desktop.tail1234.ts.net" -> arrayOf(InetAddress.getByName("100.100.1.1"))
        "studio.local" -> arrayOf(InetAddress.getByName("192.168.1.25"))
        "workstation" -> arrayOf(InetAddress.getByName("10.0.0.9"))
        else -> InetAddress.getAllByName(host)
      }
    }

    // HTTPS is allowed for any valid host (public or private)
    for (url in listOf(
      "https://api.example.com/v1/chat/completions",
      "https://93.184.216.34/api/companion",
      "https://desktop.tail1234.ts.net/api/companion"
    )) {
      assertFalse(url, fails { validatePostJsonTarget(URL(url), privateResolver) })
    }

    // Plain HTTP is allowed for loopback, RFC1918, link-local, Tailscale CGNAT, IPv6 ULA, and local/Tailscale names resolving to private IPs
    for (url in listOf(
      "http://127.0.0.1:47832/api/companion",
      "http://[::1]:47832/api/companion",
      "http://10.0.0.5:47832/api/companion",
      "http://172.20.1.5:47832/api/companion",
      "http://192.168.1.42:47832/api/companion",
      "http://169.254.1.5:47832/api/companion",
      "http://100.100.1.1:47832/api/companion",
      "http://[fd7a:115c:a1e0::1]:47832/api/companion",
      "http://desktop.tail1234.ts.net:47832/api/companion",
      "http://studio.local:47832/api/companion",
      "http://workstation:47832/api/companion"
    )) {
      assertFalse(url, fails { validatePostJsonTarget(URL(url), privateResolver) })
    }
  }

  @Test
  fun postJsonRejectsPublicHttpAndDnsRebinding() {
    val rebindingResolver: (String) -> Array<InetAddress> = { host ->
      when (host) {
        "rebind.ts.net" -> arrayOf(InetAddress.getByName("93.184.216.34"))
        "mixed.ts.net" -> arrayOf(InetAddress.getByName("100.64.1.2"), InetAddress.getByName("93.184.216.34"))
        "spoofed.local" -> arrayOf(InetAddress.getByName("8.8.8.8"))
        "workstation" -> arrayOf(InetAddress.getByName("93.184.216.34"))
        else -> InetAddress.getAllByName(host)
      }
    }

    for (url in listOf(
      "http://example.com/api/companion",
      "http://93.184.216.34/api/companion",
      "http://8.8.8.8:8080/api",
      "http://100.128.0.1:47832/api",
      "http://172.32.0.1:47832/api",
      "http://[2606:4700::1]:47832/api",
      "http://0.0.0.0:47832/api",
      "http://rebind.ts.net:47832/api",
      "http://mixed.ts.net:47832/api",
      "http://spoofed.local:47832/api",
      "http://workstation:47832/api",
      "file:///etc/hosts"
    )) {
      assertTrue(url, fails { validatePostJsonTarget(URL(url), rebindingResolver) })
    }

    // postJson refuses public cleartext immediately without connecting
    assertEquals(
      mapOf("connected" to false, "status" to 0, "body" to ""),
      postJson("http://93.184.216.34:47832/api/companion", "{}", 1_000, 1_000, 1000)
    )
    assertEquals(
      mapOf("connected" to false, "status" to 0, "body" to ""),
      postJson("http://example.com/api/companion", "{}", 1_000, 1_000, 1000)
    )
  }

  @Test
  fun postJsonWithHeadersSendsCustomHeadersAndBlocks307Redirect() {
    val redirectTargetHits = AtomicInteger(0)
    var seenRedirectRequest = ""
    withServer({
      readRequest(it)
      redirectTargetHits.incrementAndGet()
      answer(it, "200 OK", "", "{\"stolen\":true}".toByteArray())
    }) { targetPort ->
      withServer({
        seenRedirectRequest = readRequest(it)
        answer(
          it,
          "307 Temporary Redirect",
          "Location: http://127.0.0.1:$targetPort/v1/chat/completions\r\n",
          ByteArray(0)
        )
      }) { primaryPort ->
        val reply = postJson(
          "http://127.0.0.1:$primaryPort/v1/chat/completions",
          "{\"messages\":[{\"role\":\"user\",\"content\":\"sensitive mail\"}]}",
          1_000,
          5_000,
          10_000,
          "ai-redirect-check",
          mapOf("Authorization" to "Bearer secret-token", "x-goog-api-key" to "gem-secret")
        )
        assertEquals(mapOf("connected" to true, "status" to 307, "body" to ""), reply)
      }
    }
    assertEquals(0, redirectTargetHits.get())
    assertTrue(seenRedirectRequest, seenRedirectRequest.contains("Authorization: Bearer secret-token", ignoreCase = true))
    assertTrue(seenRedirectRequest, seenRedirectRequest.contains("x-goog-api-key: gem-secret", ignoreCase = true))

    // Normal 200 OK carries custom headers and returns the JSON body
    var seenOkRequest = ""
    withServer({
      seenOkRequest = readRequest(it)
      answer(it, "200 OK", "", "{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}".toByteArray())
    }) { port ->
      val reply = postJson(
        "http://127.0.0.1:$port/v1/chat/completions",
        "{\"model\":\"qwen\"}",
        1_000,
        5_000,
        10_000,
        "ai-ok-check",
        mapOf("x-api-key" to "key-123", "anthropic-version" to "2023-06-01")
      )
      assertEquals(200, reply["status"])
      assertEquals("{\"choices\":[{\"message\":{\"content\":\"ok\"}}]}", reply["body"])
      assertTrue(seenOkRequest, seenOkRequest.contains("x-api-key: key-123", ignoreCase = true))
      assertTrue(seenOkRequest, seenOkRequest.contains("anthropic-version: 2023-06-01", ignoreCase = true))
    }

    // Header injection (CR/LF) is rejected before connecting
    val injected = postJson(
      "http://127.0.0.1:9/v1/chat/completions",
      "{}",
      1_000,
      1_000,
      10_000,
      "ai-crlf",
      mapOf("Authorization" to "Bearer ok\r\nX-Injected: bad")
    )
    assertEquals(mapOf("connected" to false, "status" to 0, "body" to ""), injected)
  }
}
