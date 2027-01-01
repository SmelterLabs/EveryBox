package app.everybox.mailnative

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Socket
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocketFactory

// One HTTPS GET that never follows a redirect, so the caller can check every Location before it
// asks for it. Only https can be opened (anything else is not an HttpsURLConnection and fails).
internal fun openHttpsGet(url: String, timeoutMs: Int): HttpsURLConnection =
  (URL(url).openConnection() as HttpsURLConnection).apply {
    instanceFollowRedirects = false
    requestMethod = "GET"
    connectTimeout = timeoutMs
    readTimeout = timeoutMs
    useCaches = false
  }

// Reads at most maxBytes before deadlineNanos (System.nanoTime) and fails past either, so a body
// that never ends or drips forever costs no more than the cap and the time limit
internal fun readBounded(input: InputStream, maxBytes: Int, deadlineNanos: Long): ByteArray {
  val out = ByteArrayOutputStream()
  val buffer = ByteArray(8192)
  while (true) {
    val n = input.read(buffer, 0, minOf(buffer.size, maxBytes + 1 - out.size()))
    if (n < 0) return out.toByteArray()
    out.write(buffer, 0, n)
    if (out.size() > maxBytes) throw IOException("The response is larger than $maxBytes bytes.")
    if (System.nanoTime() > deadlineNanos) throw IOException("The response took too long.")
  }
}

private val requestThreads = Executors.newCachedThreadPool { task ->
  Thread(task, "everybox-http").apply { isDaemon = true }
}

// Runs a whole request on a thread of its own and gives up on it after timeoutMs. The connection's read
// timeout starts again with every byte, so a server that drips its handshake or headers never trips it.
private fun <T> within(timeoutMs: Int, connection: HttpURLConnection, request: () -> T): T {
  val task = requestThreads.submit(Callable(request))
  try {
    return task.get(timeoutMs.toLong(), TimeUnit.MILLISECONDS)
  } catch (e: ExecutionException) {
    throw e.cause ?: e
  } catch (_: TimeoutException) {
    throw IOException("The response took too long.")
  } finally {
    // Ends a request that was given up on; not waited for, since it may be held up by that request
    requestThreads.execute { connection.disconnect() }
  }
}

/** Whether an address is on this device, a local network, a VPN or otherwise not on the public internet. */
internal fun isPrivateAddress(address: InetAddress): Boolean {
  if (address.isAnyLocalAddress || address.isLoopbackAddress || address.isLinkLocalAddress || address.isSiteLocalAddress) return true
  val b = address.address
  fun at(i: Int) = b[i].toInt() and 255
  if (b.size == 4) return at(0) == 0 || (at(0) == 100 && at(1) in 64..127)
  if (at(0) and 0xfe == 0xfc) return true
  // Address forms that carry an IPv4 address are judged by it: ::a.b.c.d, 64:ff9b::a.b.c.d and 2002:ab:cd::
  val carried = when {
    (0..11).all { at(it) == 0 } || (at(0) == 0 && at(1) == 0x64 && at(2) == 0xff && at(3) == 0x9b) -> b.copyOfRange(12, 16)
    at(0) == 0x20 && at(1) == 0x02 -> b.copyOfRange(2, 6)
    else -> return false
  }
  return isPrivateAddress(InetAddress.getByAddress(carried))
}

// Sees the address a connection was really made to, after any name was looked up and before anything is
// sent over it. With publicOnly a connection to a private address ends there.
private class PeerCheck(private val tls: SSLSocketFactory, private val publicOnly: Boolean) : SSLSocketFactory() {
  @Volatile var peerIsPrivate = false
    private set

  override fun createSocket(connected: Socket, host: String?, port: Int, autoClose: Boolean): Socket {
    peerIsPrivate = isPrivateAddress(connected.inetAddress)
    if (peerIsPrivate && publicOnly) throw IOException("The address leads to a private network.")
    return tls.createSocket(connected, host, port, autoClose)
  }

  // An HTTPS connection always lays TLS over a socket it has connected itself
  private fun unused(): Nothing = throw IOException("Not supported.")
  override fun createSocket(host: String?, port: Int): Socket = unused()
  override fun createSocket(host: String?, port: Int, localHost: InetAddress?, localPort: Int): Socket = unused()
  override fun createSocket(host: InetAddress?, port: Int): Socket = unused()
  override fun createSocket(address: InetAddress?, port: Int, localAddress: InetAddress?, localPort: Int): Socket = unused()
  override fun getDefaultCipherSuites(): Array<String> = tls.defaultCipherSuites
  override fun getSupportedCipherSuites(): Array<String> = tls.supportedCipherSuites
}

// status, Location resolved against the requested address (null when absent), whether the server is at a
// private address, ETag/Last-Modified validators and, for a 2xx answer only, the body as UTF-8 text.
// With publicOnly a server at a private address is refused before anything is sent to it.
internal fun httpsGetWithoutRedirects(
  url: String,
  maxBytes: Int,
  timeoutMs: Int,
  publicOnly: Boolean,
  ifNoneMatch: String? = null,
  ifModifiedSince: String? = null
): Map<String, Any?> {
  val deadline = System.nanoTime() + timeoutMs * 1_000_000L
  val connection = openHttpsGet(url, timeoutMs)
  if (!ifNoneMatch.isNullOrBlank()) connection.setRequestProperty("If-None-Match", ifNoneMatch)
  if (!ifModifiedSince.isNullOrBlank()) connection.setRequestProperty("If-Modified-Since", ifModifiedSince)
  val peer = PeerCheck(connection.sslSocketFactory, publicOnly)
  connection.sslSocketFactory = peer
  return within(timeoutMs, connection) {
    val status = connection.responseCode
    val body = if (status in 200..299) connection.inputStream.use { readBounded(it, maxBytes, deadline) } else ByteArray(0)
    mapOf(
      "status" to status,
      "location" to connection.getHeaderField("Location")?.let { URL(URL(url), it).toString() },
      "body" to String(body, Charsets.UTF_8),
      "privateAddress" to peer.peerIsPrivate,
      "etag" to connection.getHeaderField("ETag"),
      "lastModified" to connection.getHeaderField("Last-Modified")
    )
  }
}

// The running requests that can be cancelled, by the id their caller gave them
private val running = ConcurrentHashMap<String, HttpURLConnection>()

/** Hangs up on a request made with this id, which then ends like one that got no answer. */
internal fun cancelPost(id: String) {
  running.remove(id)?.let { requestThreads.execute { it.disconnect() } }
}

private val IPV4_LITERAL_RE = Regex("^\\d{1,3}(?:\\.\\d{1,3}){3}$")

/**
 * Whether a lowercased hostname (without IPv6 brackets or trailing dot) may be reached over
 * plain http:// once every resolved IP is also verified to be private/loopback/Tailscale.
 */
internal fun isAllowedCleartextHostname(host: String): Boolean {
  if (host.isEmpty()) return false
  if (host == "localhost" || !host.contains('.')) return true
  return host.endsWith(".ts.net") ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
}

private fun isIpLiteral(host: String): Boolean = host.contains(':') || IPV4_LITERAL_RE.matches(host)

/**
 * Validates the target URL and resolved IP addresses for postJson before opening a socket:
 * - https:// is allowed for any valid host.
 * - http:// is allowed ONLY for loopback, RFC1918 private LAN, link-local, Tailscale CGNAT
 *   (100.64.0.0/10), IPv6 ULA, or *.ts.net / .local / single-label LAN hosts whose resolved IPs
 *   are ALL private/loopback/Tailscale (blocking public cleartext and DNS rebinding).
 */
internal fun validatePostJsonTarget(
  parsed: URL,
  resolveAll: (String) -> Array<InetAddress> = { InetAddress.getAllByName(it) }
) {
  val scheme = parsed.protocol.lowercase()
  if (scheme != "https" && scheme != "http") {
    throw IOException("Unsupported URL scheme for postJson: $scheme")
  }
  val host = parsed.host.trim().lowercase().removePrefix("[").removeSuffix("]").trimEnd('.')
  if (host.isEmpty()) {
    throw IOException("Missing host for postJson.")
  }
  if (scheme == "https") return

  if (!isIpLiteral(host) && !isAllowedCleartextHostname(host)) {
    throw IOException("Plain http:// is only allowed for local network or Tailscale addresses.")
  }
  val resolved = try {
    resolveAll(host)
  } catch (e: Exception) {
    throw IOException("Could not resolve host for postJson: $host", e)
  }
  if (resolved.isEmpty() || resolved.any { !isPrivateAddress(it) || it.isAnyLocalAddress }) {
    throw IOException("Plain http:// host resolved to a non-private address.")
  }
}

private val FORBIDDEN_POST_HEADERS = setOf("host", "content-length", "connection", "transfer-encoding")

// One JSON POST for the paired computer or mobile AI provider, answered with whether a server took the
// connection at all, the status (0 when no whole answer came) and the body. Whoever holds the address may
// answer, so a redirect is never followed (instanceFollowRedirects = false), the body is read as sent
// (never unpacked) up to maxBytes, and the whole call has a time limit. The request goes out once: a fixed
// length keeps the HTTP client from sending it again by itself.
internal fun postJson(
  url: String,
  json: String,
  connectTimeoutMs: Int,
  timeoutMs: Int,
  maxBytes: Int,
  id: String = "",
  headers: Map<String, String> = emptyMap()
): Map<String, Any?> {
  val parsedUrl = try {
    URL(url)
  } catch (_: Exception) {
    return mapOf("connected" to false, "status" to 0, "body" to "")
  }
  try {
    validatePostJsonTarget(parsedUrl)
  } catch (_: IOException) {
    return mapOf("connected" to false, "status" to 0, "body" to "")
  }
  val sanitizedHeaders = mutableListOf<Pair<String, String>>()
  for ((rawName, rawValue) in headers) {
    val name = rawName.trim()
    if (name.isEmpty()) continue
    if (name.any { it == '\r' || it == '\n' || it == ':' } || rawValue.any { it == '\r' || it == '\n' }) {
      return mapOf("connected" to false, "status" to 0, "body" to "")
    }
    if (name.lowercase() in FORBIDDEN_POST_HEADERS) continue
    sanitizedHeaders.add(name to rawValue)
  }
  val deadline = System.nanoTime() + timeoutMs * 1_000_000L
  val bytes = json.toByteArray(Charsets.UTF_8)
  val connection = (parsedUrl.openConnection() as HttpURLConnection).apply {
    instanceFollowRedirects = false
    requestMethod = "POST"
    doOutput = true
    connectTimeout = connectTimeoutMs
    readTimeout = timeoutMs
    useCaches = false
    setFixedLengthStreamingMode(bytes.size)
    setRequestProperty("Content-Type", "application/json")
    setRequestProperty("Accept-Encoding", "identity")
    setRequestProperty("Connection", "close")
    for ((name, value) in sanitizedHeaders) {
      setRequestProperty(name, value)
    }
  }
  val connected = AtomicBoolean(false)
  if (id.isNotEmpty()) running[id] = connection
  try {
    return within(timeoutMs, connection) {
      connection.connect()
      connected.set(true)
      // Cancelled while it was still connecting, when there was nothing to hang up on
      if (id.isNotEmpty() && !running.containsKey(id)) throw IOException("The request was cancelled.")
      connection.outputStream.use { it.write(bytes) }
      val status = connection.responseCode
      val body = if (status in 300..399) {
        ByteArray(0)
      } else {
        val stream = if (status >= 400) connection.errorStream else connection.inputStream
        stream?.use { readBounded(it, maxBytes, deadline) } ?: ByteArray(0)
      }
      mapOf("connected" to true, "status" to status, "body" to String(body, Charsets.UTF_8))
    }
  } catch (_: IOException) {
    return mapOf("connected" to connected.get(), "status" to 0, "body" to "")
  } finally {
    if (id.isNotEmpty()) running.remove(id)
  }
}
