package app.everybox.mailnative

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.URL
import javax.net.ssl.HttpsURLConnection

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

// status, Location resolved against the requested address (null when absent) and, for a 2xx
// answer only, the body as UTF-8 text
internal fun httpsGetWithoutRedirects(url: String, maxBytes: Int, timeoutMs: Int): Map<String, Any?> {
  val deadline = System.nanoTime() + timeoutMs * 1_000_000L
  val connection = openHttpsGet(url, timeoutMs)
  try {
    val status = connection.responseCode
    val body = if (status in 200..299) connection.inputStream.use { readBounded(it, maxBytes, deadline) } else ByteArray(0)
    return mapOf(
      "status" to status,
      "location" to connection.getHeaderField("Location")?.let { URL(URL(url), it).toString() },
      "body" to String(body, Charsets.UTF_8)
    )
  } finally {
    connection.disconnect()
  }
}
