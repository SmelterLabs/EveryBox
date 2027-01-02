package app.everybox.mailnative

import jakarta.mail.Address
import jakarta.mail.BodyPart
import jakarta.mail.FetchProfile
import jakarta.mail.Flags
import jakarta.mail.Folder
import jakarta.mail.Message
import jakarta.mail.MessagingException
import jakarta.mail.Multipart
import jakarta.mail.Part
import jakarta.mail.SendFailedException
import jakarta.mail.Session
import jakarta.mail.Store
import jakarta.mail.Transport
import jakarta.mail.UIDFolder
import jakarta.mail.internet.ContentType
import jakarta.mail.internet.InternetAddress
import jakarta.mail.internet.MimeMessage
import jakarta.mail.internet.MimeUtility
import org.eclipse.angus.mail.imap.IMAPFolder
import org.eclipse.angus.mail.imap.IMAPStore
import org.eclipse.angus.mail.smtp.SMTPSendFailedException
import java.nio.charset.Charset
import java.util.Date
import java.util.Properties
import java.util.UUID

internal data class ImapAccountConfig(
  val email: String,
  val username: String,
  val password: String,
  val imapHost: String,
  val imapPort: Int,
  val imapSecure: Boolean,
  val smtpHost: String,
  val smtpPort: Int,
  val smtpSecure: Boolean,
  val smtpUsername: String?,
  val smtpPassword: String?
)

internal class ImapSmtpEngine {

  companion object {
    private const val MAX_INBOX_RECONCILE_UIDS = 500
    private const val DEFAULT_SECONDARY_FOLDER_LIMIT = 25
    // A sync stops downloading new mail after this long and hands over what it has; the next one goes on from there
    private const val DOWNLOAD_BUDGET_NANOS = 60_000_000_000L
    // A sender decides how many parts a message has. Every text part costs one request to the server
    private const val MAX_PARTS = 1_000
    private const val MAX_TEXT_PARTS = 50
    private const val MAX_INLINE_IMAGES = 20
    private const val MAX_INLINE_IMAGE_BYTES = 1_000_000
    private const val MAX_INLINE_TOTAL_BYTES = 2_000_000
    private const val MAX_INLINED_HTML_CHARS = 2_000_000
    private val SAFE_INLINE_IMAGE_MIME = Regex("^image/(png|jpeg|jpg|gif|webp|bmp|avif)$", RegexOption.IGNORE_CASE)
    private val CID_REF_RE = Regex("cid:([^\"'\\s)<>]+)", RegexOption.IGNORE_CASE)
    // Written by a server that received the message from somewhere else, never on a copy the owner saved
    private val DELIVERY_HEADERS = listOf("Delivered-To", "Return-Path", "Authentication-Results")
  }

  private fun createImapProperties(cfg: ImapAccountConfig, readTimeoutMs: Int): Properties {
    val props = Properties()
    val protocol = if (cfg.imapSecure) "imaps" else "imap"
    props["mail.store.protocol"] = protocol
    props["mail.$protocol.host"] = cfg.imapHost
    props["mail.$protocol.port"] = cfg.imapPort.toString()
    props["mail.$protocol.connectiontimeout"] = "15000"
    props["mail.$protocol.timeout"] = readTimeoutMs.toString()
    props["mail.$protocol.writetimeout"] = "15000"
    if (cfg.imapSecure) {
      props["mail.imaps.ssl.enable"] = "true"
      props["mail.imaps.ssl.checkserveridentity"] = "true"
    } else {
      props["mail.imap.starttls.enable"] = "true"
      props["mail.imap.starttls.required"] = "true"
      props["mail.imap.ssl.checkserveridentity"] = "true"
    }
    return props
  }

  private fun createSmtpProperties(cfg: ImapAccountConfig): Properties {
    val props = Properties()
    val protocol = if (cfg.smtpSecure) "smtps" else "smtp"
    props["mail.transport.protocol"] = protocol
    props["mail.$protocol.host"] = cfg.smtpHost
    props["mail.$protocol.port"] = cfg.smtpPort.toString()
    props["mail.$protocol.auth"] = "true"
    props["mail.$protocol.connectiontimeout"] = "15000"
    props["mail.$protocol.timeout"] = "25000"
    props["mail.$protocol.writetimeout"] = "20000"
    if (cfg.smtpSecure) {
      props["mail.smtps.ssl.enable"] = "true"
      props["mail.smtps.ssl.checkserveridentity"] = "true"
    } else {
      props["mail.smtp.starttls.enable"] = "true"
      props["mail.smtp.starttls.required"] = "true"
      props["mail.smtp.ssl.checkserveridentity"] = "true"
    }
    return props
  }

  fun openImapStore(cfg: ImapAccountConfig, readTimeoutMs: Int = 25_000): Store {
    val props = createImapProperties(cfg, readTimeoutMs)
    val session = Session.getInstance(props)
    val protocol = if (cfg.imapSecure) "imaps" else "imap"
    val store = session.getStore(protocol)
    store.connect(cfg.imapHost, cfg.imapPort, cfg.username, cfg.password)
    return store
  }

  fun discoverSpecialFolders(store: Store): Map<String, String> {
    val result = mutableMapOf<String, String>()
    result["inbox"] = "INBOX"
    try {
      val defaultFolder = store.defaultFolder
      val allFolders = defaultFolder.list("*")
      for (folder in allFolders) {
        val fullName = folder.fullName
        val lower = fullName.lowercase()
        val attrs = if (folder is IMAPFolder) {
          try {
            folder.attributes.map { it.lowercase() }
          } catch (_: Throwable) {
            emptyList()
          }
        } else {
          emptyList()
        }

        if ("\\sent" in attrs || (!result.containsKey("sent") && (lower == "sent" || lower.endsWith("/sent") || lower.contains("sent mail") || lower.contains("sent items")))) {
          result["sent"] = fullName
        }
        if ("\\drafts" in attrs || (!result.containsKey("drafts") && (lower == "drafts" || lower.endsWith("/drafts")))) {
          result["drafts"] = fullName
        }
        if ("\\trash" in attrs || (!result.containsKey("trash") && (lower == "trash" || lower.endsWith("/trash") || lower.contains("deleted items") || lower == "bin" || lower.endsWith("/bin")))) {
          result["trash"] = fullName
        }
        if ("\\junk" in attrs || (!result.containsKey("junk") && (lower == "spam" || lower == "junk" || lower.endsWith("/spam") || lower.endsWith("/junk")))) {
          result["junk"] = fullName
        }
        if ("\\archive" in attrs || "\\all" in attrs || (!result.containsKey("archive") && (lower == "archive" || lower.endsWith("/archive") || lower.contains("all mail")))) {
          result["archive"] = fullName
        }
      }
    } catch (_: Throwable) {
      // Fall back to INBOX only if LIST * is restricted
    }
    return result
  }

  fun testConnection(cfg: ImapAccountConfig): Map<String, Any?> {
    var store: Store? = null
    var transport: Transport? = null
    try {
      store = openImapStore(cfg)
      val specialFolders = discoverSpecialFolders(store)

      val smtpProps = createSmtpProperties(cfg)
      val smtpSession = Session.getInstance(smtpProps)
      val smtpProtocol = if (cfg.smtpSecure) "smtps" else "smtp"
      transport = smtpSession.getTransport(smtpProtocol)
      val smtpUser = cfg.smtpUsername?.takeIf { it.isNotBlank() } ?: cfg.username
      val smtpPass = cfg.smtpPassword?.takeIf { it.isNotBlank() } ?: cfg.password
      transport.connect(cfg.smtpHost, cfg.smtpPort, smtpUser, smtpPass)

      return mapOf(
        "ok" to true,
        "specialFolders" to specialFolders
      )
    } finally {
      try { transport?.close() } catch (_: Throwable) {}
      try { store?.close() } catch (_: Throwable) {}
    }
  }

  fun syncAccount(
    cfg: ImapAccountConfig,
    maxInboxMessages: Int = 40,
    maxSentMessages: Int = 15,
    knownUidsByFolder: Map<String, Pair<Long, Set<Long>>> = emptyMap(),
    maxSecondaryMessages: Int = DEFAULT_SECONDARY_FOLDER_LIMIT
  ): Map<String, Any?> {
    var store: Store? = null
    try {
      store = openImapStore(cfg)
      val downloadUntil = System.nanoTime() + DOWNLOAD_BUDGET_NANOS
      val specialFolders = discoverSpecialFolders(store)
      val messagesOut = mutableListOf<Map<String, Any?>>()
      val flagUpdatesOut = mutableListOf<Map<String, Any?>>()
      val folderStates = mutableMapOf<String, Map<String, Any?>>()
      var inboxUids: List<Long> = emptyList()
      var inboxTruncated = false

      val targets = mutableListOf<Pair<String, Int>>()
      targets.add("inbox" to maxInboxMessages)
      if (maxSentMessages > 0) {
        if (specialFolders.containsKey("sent")) {
          targets.add("sent" to maxSentMessages)
        }
        if (maxSecondaryMessages > 0) {
          for (secondaryRole in listOf("archive", "trash", "drafts", "junk")) {
            if (specialFolders.containsKey(secondaryRole)) {
              targets.add(secondaryRole to maxSecondaryMessages)
            }
          }
        }
      }

      val syncedPaths = mutableSetOf<String>()
      for ((role, limit) in targets) {
        val folderPath = specialFolders[role] ?: continue
        if (!syncedPaths.add(folderPath)) continue
        val folder = store.getFolder(folderPath)
        if (!folder.exists()) continue
        try {
          folder.open(Folder.READ_ONLY)
          val total = folder.messageCount
          val uidFolder = folder as? UIDFolder
          val uidValidity = try { uidFolder?.uidValidity ?: 0L } catch (_: Throwable) { 0L }
          var maxUid = 0L
          val presentUids = mutableListOf<Long>()
          var truncated = false
          var start = 1

          val knownEntry = knownUidsByFolder[folderPath]
          val cachedUids = if (knownEntry != null && uidValidity != 0L && knownEntry.first == uidValidity) {
            knownEntry.second
          } else {
            emptySet()
          }

          if (total > 0 && limit > 0) {
            start = maxOf(1, total - limit + 1)
            truncated = start > 1
            val msgs = folder.getMessages(start, total)
            val fp = FetchProfile()
            fp.add(FetchProfile.Item.FLAGS)
            fp.add(UIDFolder.FetchProfileItem.UID)
            folder.fetch(msgs, fp)

            val newMsgs = mutableListOf<Pair<Message, Long>>()
            for (msg in msgs.reversed()) {
              try {
                val uid = try { uidFolder?.getUID(msg) ?: msg.messageNumber.toLong() } catch (_: Throwable) { msg.messageNumber.toLong() }
                if (uid > maxUid) maxUid = uid
                presentUids.add(uid)
                if (uid in cachedUids) {
                  val flags = msg.flags
                  flagUpdatesOut.add(
                    mapOf(
                      "uid" to uid,
                      "folderPath" to folderPath,
                      "folderRole" to role,
                      "isRead" to flags.contains(Flags.Flag.SEEN),
                      "isStarred" to flags.contains(Flags.Flag.FLAGGED),
                      "isReplied" to flags.contains(Flags.Flag.ANSWERED)
                    )
                  )
                } else {
                  newMsgs.add(msg to uid)
                }
              } catch (_: Throwable) {
                // Skip single malformed message rather than aborting whole folder sync
              }
            }

            if (newMsgs.isNotEmpty()) {
              val envFp = FetchProfile()
              envFp.add(FetchProfile.Item.ENVELOPE)
              // All of them at once: the order of some tells which ones the receiving server wrote
              envFp.add(IMAPFolder.FetchProfileItem.HEADERS)
              folder.fetch(newMsgs.map { it.first }.toTypedArray(), envFp)
              for ((msg, uid) in newMsgs) {
                // Never before one message is through, so every sync gets further
                if (messagesOut.isNotEmpty() && System.nanoTime() > downloadUntil) break
                try {
                  val parsed = parseMessage(msg, role, folderPath, uid, cfg.email)
                  messagesOut.add(parsed)
                } catch (_: Throwable) {
                  // Skip single malformed message rather than aborting whole folder sync
                }
              }
            }
          }

          if (role == "inbox") {
            if (total > 0) {
              val reconcileStart = maxOf(1, total - MAX_INBOX_RECONCILE_UIDS + 1)
              inboxTruncated = total > MAX_INBOX_RECONCILE_UIDS
              val allInboxUids = mutableListOf<Long>()
              allInboxUids.addAll(presentUids)
              val olderEnd = if (presentUids.isEmpty()) total else start - 1
              if (reconcileStart <= olderEnd) {
                val olderMsgs = folder.getMessages(reconcileStart, olderEnd)
                val uidFp = FetchProfile()
                uidFp.add(UIDFolder.FetchProfileItem.UID)
                folder.fetch(olderMsgs, uidFp)
                for (olderMsg in olderMsgs.reversed()) {
                  try {
                    val uid = try {
                      uidFolder?.getUID(olderMsg) ?: olderMsg.messageNumber.toLong()
                    } catch (_: Throwable) {
                      olderMsg.messageNumber.toLong()
                    }
                    allInboxUids.add(uid)
                  } catch (_: Throwable) {
                    // Skip malformed message rather than aborting UID reconciliation
                  }
                }
              }
              inboxUids = if (allInboxUids.size > MAX_INBOX_RECONCILE_UIDS) {
                allInboxUids.take(MAX_INBOX_RECONCILE_UIDS)
              } else {
                allInboxUids
              }
            } else {
              inboxUids = emptyList()
              inboxTruncated = false
            }
          }

          folderStates[folderPath] = mapOf(
            "role" to role,
            "uidValidity" to uidValidity,
            "lastUid" to maxUid,
            "messageCount" to total,
            "presentUids" to presentUids,
            "truncated" to truncated
          )
        } catch (err: Throwable) {
          if (role == "inbox") throw err
          // Skip unreadable secondary folder (e.g. non-selectable Archive/Drafts) rather than aborting sync
        } finally {
          if (folder.isOpen) {
            try { folder.close(false) } catch (_: Throwable) {}
          }
        }
      }

      return mapOf(
        "ok" to true,
        "specialFolders" to specialFolders,
        "folderStates" to folderStates,
        "messages" to messagesOut,
        "flagUpdates" to flagUpdatesOut,
        "inboxUids" to inboxUids,
        "inboxTruncated" to inboxTruncated
      )
    } finally {
      try { store?.close() } catch (_: Throwable) {}
    }
  }

  fun applyMutation(
    cfg: ImapAccountConfig,
    action: String,
    folderPath: String,
    uid: Long,
    targetFolderPath: String?
  ): Map<String, Any?> = applyMutations(cfg, action, folderPath, listOf(uid), targetFolderPath)

  fun applyMutations(
    cfg: ImapAccountConfig,
    action: String,
    folderPath: String,
    uids: List<Long>,
    targetFolderPath: String?
  ): Map<String, Any?> {
    if (uids.isEmpty()) return mapOf("ok" to true, "skipped" to true)
    var store: Store? = null
    var folder: Folder? = null
    try {
      store = openImapStore(cfg)
      folder = store.getFolder(folderPath)
      if (!folder.exists()) {
        return mapOf("ok" to false, "error" to "Folder not found: $folderPath")
      }
      folder.open(Folder.READ_WRITE)
      val uidFolder = folder as? UIDFolder
        ?: return mapOf("ok" to false, "error" to "Folder does not support UIDs")
      val msgs = uids.distinct().mapNotNull { uidFolder.getMessageByUID(it) }.toTypedArray()
      if (msgs.isEmpty()) {
        return mapOf("ok" to true, "skipped" to true)
      }

      when (action) {
        "read" -> folder.setFlags(msgs, Flags(Flags.Flag.SEEN), true)
        "unread" -> folder.setFlags(msgs, Flags(Flags.Flag.SEEN), false)
        "star" -> folder.setFlags(msgs, Flags(Flags.Flag.FLAGGED), true)
        "unstar" -> folder.setFlags(msgs, Flags(Flags.Flag.FLAGGED), false)
        "archive", "trash" -> {
          // Never flag or expunge anything unless the message has a real folder to go to
          val destPath = targetFolderPath?.takeIf { it.isNotBlank() && it != folderPath }
            ?: return mapOf("ok" to false, "error" to "No $action folder on this account")
          val dest = store.getFolder(destPath)
          if (!dest.exists()) {
            return mapOf("ok" to false, "error" to "Folder not found: $destPath")
          }
          val imapStore = store as IMAPStore
          val imapFolder = folder as IMAPFolder
          if (imapStore.hasCapability("MOVE")) {
            imapFolder.moveMessages(msgs, dest)
          } else {
            imapFolder.copyMessages(msgs, dest)
            folder.setFlags(msgs, Flags(Flags.Flag.DELETED), true)
            // UID EXPUNGE removes only these messages; without UIDPLUS they stay flagged rather than
            // expunging other messages in the folder
            if (imapStore.hasCapability("UIDPLUS")) imapFolder.expunge(msgs)
          }
        }
        "delete" -> {
          folder.setFlags(msgs, Flags(Flags.Flag.DELETED), true)
          if ((store as IMAPStore).hasCapability("UIDPLUS")) (folder as IMAPFolder).expunge(msgs)
        }
        else -> return mapOf("ok" to false, "error" to "Unsupported action: $action")
      }

      return mapOf("ok" to true)
    } finally {
      if (folder?.isOpen == true) {
        try { folder.close(false) } catch (_: Throwable) {}
      }
      try { store?.close() } catch (_: Throwable) {}
    }
  }

  fun sendMessage(
    cfg: ImapAccountConfig,
    fromName: String?,
    toList: List<String>,
    ccList: List<String>,
    bccList: List<String>,
    subject: String,
    bodyText: String,
    inReplyTo: String?,
    references: String?,
    sentFolderPath: String?
  ): Map<String, Any?> {
    val smtpProps = createSmtpProperties(cfg)
    val session = Session.getInstance(smtpProps)
    val mime = MimeMessage(session)

    val fromAddr = if (!fromName.isNullOrBlank()) {
      InternetAddress(cfg.email, fromName, "UTF-8")
    } else {
      InternetAddress(cfg.email)
    }
    mime.setFrom(fromAddr)

    toList.filter { it.isNotBlank() }.forEach {
      mime.addRecipient(Message.RecipientType.TO, plainRecipient(it))
    }
    ccList.filter { it.isNotBlank() }.forEach {
      mime.addRecipient(Message.RecipientType.CC, plainRecipient(it))
    }
    bccList.filter { it.isNotBlank() }.forEach {
      mime.addRecipient(Message.RecipientType.BCC, plainRecipient(it))
    }

    mime.setSubject(subject, "UTF-8")
    mime.sentDate = Date()
    val domain = cfg.email.substringAfter("@", "everybox.local")
    val msgId = "<${UUID.randomUUID()}@$domain>"
    mime.setHeader("Message-ID", msgId)
    // Reply ids come from received mail: only a well-formed list of <id> values is written, so a
    // line break in one can never start a new header
    plainMessageIds(inReplyTo)?.let { mime.setHeader("In-Reply-To", it) }
    plainMessageIds(references)?.let { mime.setHeader("References", it) }
    mime.setText(bodyText, "UTF-8")
    mime.saveChanges()

    val smtpProtocol = if (cfg.smtpSecure) "smtps" else "smtp"
    var transport: Transport? = null
    try {
      transport = session.getTransport(smtpProtocol)
      val smtpUser = cfg.smtpUsername?.takeIf { it.isNotBlank() } ?: cfg.username
      val smtpPass = cfg.smtpPassword?.takeIf { it.isNotBlank() } ?: cfg.password
      transport.connect(cfg.smtpHost, cfg.smtpPort, smtpUser, smtpPass)
      handOver(transport, mime)
    } finally {
      try { transport?.close() } catch (_: Throwable) {}
    }

    // Best-effort append to IMAP Sent folder (skip Gmail since Gmail auto-saves sent mail)
    val isGmail = cfg.imapHost.lowercase().contains("gmail.com")
    if (!isGmail && !sentFolderPath.isNullOrBlank()) {
      var store: Store? = null
      var sentFolder: Folder? = null
      try {
        store = openImapStore(cfg)
        sentFolder = store.getFolder(sentFolderPath)
        if (sentFolder.exists()) {
          sentFolder.open(Folder.READ_WRITE)
          mime.setFlag(Flags.Flag.SEEN, true)
          sentFolder.appendMessages(arrayOf(mime))
        }
      } catch (_: Throwable) {
        // Non-fatal: SMTP send already succeeded
      } finally {
        if (sentFolder?.isOpen == true) {
          try { sentFolder.close(false) } catch (_: Throwable) {}
        }
        try { store?.close() } catch (_: Throwable) {}
      }
    }

    return mapOf(
      "ok" to true,
      "messageId" to msgId
    )
  }

  internal fun parseMessage(
    msg: Message,
    folderRole: String,
    folderPath: String,
    uid: Long,
    accountEmail: String
  ): Map<String, Any?> {
    val fromArr = msg.from
    val from = parseAddress(fromArr?.firstOrNull())
    val toList = safeRecipients(msg, Message.RecipientType.TO)
    val ccList = safeRecipients(msg, Message.RecipientType.CC)
    val bccList = safeRecipients(msg, Message.RecipientType.BCC)
    val subject = decodeHeader(msg.subject) ?: "(No subject)"
    // A message without a Message-ID gets none: a made-up id is one a sender could copy into their
    // own header to be filed into this conversation
    val messageId = msg.getHeader("Message-ID")?.firstOrNull()?.trim()?.takeIf { it.isNotEmpty() }
    val inReplyTo = msg.getHeader("In-Reply-To")?.firstOrNull()?.trim()
    val references = msg.getHeader("References")?.firstOrNull()?.trim()
    val listUnsubscribe = msg.getHeader("List-Unsubscribe")?.firstOrNull()?.trim()?.takeIf { it.isNotEmpty() }
    val autoSubmittedRaw = msg.getHeader("Auto-Submitted")?.firstOrNull()?.trim()
    val autoSubmitted = !autoSubmittedRaw.isNullOrEmpty() &&
      !autoSubmittedRaw.substringBefore(";").trim().equals("no", ignoreCase = true)
    val sentAt = (msg.receivedDate ?: msg.sentDate ?: Date()).time
    val isRead = msg.flags.contains(Flags.Flag.SEEN)
    val isStarred = msg.flags.contains(Flags.Flag.FLAGGED)
    val isReplied = msg.flags.contains(Flags.Flag.ANSWERED)

    val content = ExtractedContent()
    extractPart(msg, content, 0)

    val plainText = content.text.toString().trim()
    val rawHtmlText = content.html.toString().trim().take(150_000)
    val inlined = inlineCidImages(rawHtmlText, content.inlineImages)
    val htmlText = inlined.html
    for (candidate in content.inlineCandidates) {
      val wasInlined = candidate.inlinedDataUrl != null && candidate.inlinedDataUrl in inlined.usedDataUrls
      if (!wasInlined && !candidate.fileName.isNullOrBlank()) {
        content.attachments.add(
          mapOf(
            "filename" to candidate.fileName,
            "contentType" to candidate.contentType,
            "size" to candidate.size
          )
        )
      }
    }
    val fallbackText = if (plainText.isNotEmpty()) {
      plainText
    } else if (rawHtmlText.isNotEmpty()) {
      stripHtmlToText(rawHtmlText)
    } else {
      ""
    }
    val snippet = fallbackText.replace(Regex("\\s+"), " ").trim().take(180)
    // Anyone can write the account's address into From, so mail counts as the owner's by where the server
    // filed it. Outside Sent and the folders strangers reach, a copy with no trace of a delivery is theirs too
    val isSelf = folderRole == "sent" || (
      folderRole != "inbox" && folderRole != "junk" &&
        from["email"].toString().equals(accountEmail, ignoreCase = true) &&
        DELIVERY_HEADERS.none { msg.getHeader(it) != null }
      )

    return mapOf(
      "uid" to uid,
      "folderRole" to folderRole,
      "folderPath" to folderPath,
      "messageId" to messageId,
      "inReplyTo" to inReplyTo,
      "references" to references,
      "listUnsubscribe" to listUnsubscribe,
      "autoSubmitted" to autoSubmitted,
      "senderCheckHeaders" to senderCheckHeaders(msg),
      "fromName" to from["name"],
      "fromEmail" to from["email"],
      "to" to toList,
      "cc" to ccList,
      "bcc" to bccList,
      "toAddresses" to toList,
      "ccAddresses" to ccList,
      "bccAddresses" to bccList,
      "subject" to subject,
      "snippet" to snippet,
      "bodyText" to fallbackText.take(50_000),
      "bodyHtml" to htmlText,
      "sentAt" to sentAt,
      "isRead" to isRead,
      "isStarred" to isStarred,
      "isReplied" to isReplied,
      "isSelf" to isSelf,
      "attachments" to content.attachments
    )
  }

  private fun safeRecipients(msg: Message, type: Message.RecipientType): List<Map<String, String>> {
    val recipients = try {
      msg.getRecipients(type)
    } catch (_: Throwable) {
      null
    } ?: emptyArray()
    return recipients.map { parseAddress(it) }
  }

  private data class InlineImageCandidate(
    val cid: String,
    val fileName: String?,
    val contentType: String,
    val size: Int,
    val inlinedDataUrl: String?
  )

  private data class InlinedHtmlResult(
    val html: String,
    val usedDataUrls: Set<String>
  )

  private class ExtractedContent {
    var parts = 0
    var textParts = 0
    var inlineImageBytes = 0
    val text = StringBuilder()
    val html = StringBuilder()
    val attachments = mutableListOf<Map<String, Any?>>()
    val inlineImages = mutableMapOf<String, String>()
    val inlineCandidates = mutableListOf<InlineImageCandidate>()
  }

  private fun extractPart(part: Part, out: ExtractedContent, depth: Int) {
    if (depth > 8 || ++out.parts > MAX_PARTS) return
    val disposition = try { part.disposition } catch (_: Throwable) { null }
    val fileName = try { part.fileName?.let { decodeHeader(it) } } catch (_: Throwable) { null }
    val contentIdRaw = try { part.getHeader("Content-ID")?.firstOrNull() } catch (_: Throwable) { null }
    val normalizedCid = contentIdRaw?.trim()?.removePrefix("<")?.removeSuffix(">")?.trim()?.lowercase()
    val mimeType = try { part.contentType?.substringBefore(";")?.trim()?.lowercase() } catch (_: Throwable) { null }

    if (
      !normalizedCid.isNullOrEmpty() &&
      !mimeType.isNullOrEmpty() &&
      SAFE_INLINE_IMAGE_MIME.matches(mimeType) &&
      !Part.ATTACHMENT.equals(disposition, ignoreCase = true)
    ) {
      val displayContentType = try {
        part.contentType?.substringBefore(";")?.trim() ?: mimeType
      } catch (_: Throwable) {
        mimeType
      }
      var inlinedDataUrl: String? = null
      var readSize = 0
      if (out.inlineImages.size < MAX_INLINE_IMAGES && !out.inlineImages.containsKey(normalizedCid)) {
        val remaining = minOf(MAX_INLINE_IMAGE_BYTES, MAX_INLINE_TOTAL_BYTES - out.inlineImageBytes)
        if (remaining > 0 && (part.size <= 0 || part.size <= remaining * 2)) {
          val bytes = readPartBytes(part, remaining)
          if (bytes != null && bytes.isNotEmpty()) {
            readSize = bytes.size
            val dataUrl = "data:$mimeType;base64,${encodeBase64(bytes)}"
            out.inlineImageBytes += bytes.size
            out.inlineImages[normalizedCid] = dataUrl
            inlinedDataUrl = dataUrl
          }
        }
      }
      out.inlineCandidates.add(
        InlineImageCandidate(
          cid = normalizedCid,
          fileName = fileName,
          contentType = displayContentType,
          size = if (part.size > 0) part.size else readSize,
          inlinedDataUrl = inlinedDataUrl
        )
      )
      return
    }

    if (Part.ATTACHMENT.equals(disposition, ignoreCase = true) || (!fileName.isNullOrBlank() && !part.isMimeType("text/*"))) {
      out.attachments.add(
        mapOf(
          "filename" to (fileName ?: "attachment"),
          "contentType" to (part.contentType?.substringBefore(";")?.trim() ?: "application/octet-stream"),
          "size" to maxOf(0, part.size)
        )
      )
      return
    }

    // Each text part is read only up to the room left in its body budget (50,000 chars of text,
    // 150,000 of HTML), so a huge part is neither downloaded nor held in memory
    if (part.isMimeType("text/*") && ++out.textParts > MAX_TEXT_PARTS) return
    when {
      part.isMimeType("text/plain") -> {
        val room = 50_000 - out.text.length - 1
        val str = if (room > 0) readPartText(part, room) else ""
        if (str.isNotEmpty()) {
          if (out.text.isNotEmpty()) out.text.append("\n")
          out.text.append(str)
        }
      }
      part.isMimeType("text/html") -> {
        val room = 150_000 - out.html.length
        if (room > 0) out.html.append(readPartText(part, room))
      }
      part.isMimeType("multipart/*") -> {
        val mp = try { part.content as? Multipart } catch (_: Throwable) { null } ?: return
        for (i in 0 until minOf(mp.count, MAX_PARTS)) {
          val bp: BodyPart = mp.getBodyPart(i)
          extractPart(bp, out, depth + 1)
        }
      }
    }
  }

  private fun parseAddress(addr: Address?): Map<String, String> {
    if (addr is InternetAddress) {
      val email = addr.address?.trim() ?: ""
      val personal = decodeHeader(addr.personal)?.trim()?.takeIf { it.isNotEmpty() }
        ?: email.substringBefore("@")
      return mapOf("name" to personal, "email" to email)
    }
    val raw = addr?.toString()?.trim() ?: ""
    return mapOf("name" to raw.substringBefore("@"), "email" to raw)
  }

  private fun decodeHeader(value: String?): String? {
    if (value.isNullOrBlank()) return value
    return try {
      MimeUtility.decodeText(value)
    } catch (_: Throwable) {
      value
    }
  }

  private fun inlineCidImages(html: String, inlineImages: Map<String, String>): InlinedHtmlResult {
    if (html.isEmpty() || inlineImages.isEmpty() || !html.contains("cid:", ignoreCase = true)) {
      return InlinedHtmlResult(html, emptySet())
    }
    var currentLength = html.length
    val shown = mutableSetOf<String>()
    val replaced = CID_REF_RE.replace(html) { match ->
      val rawId = match.groupValues[1]
      val decoded = try {
        java.net.URLDecoder.decode(rawId, "UTF-8")
      } catch (_: Throwable) {
        rawId
      }
      val norm = decoded.trim().removePrefix("<").removeSuffix(">").trim().lowercase()
      val dataUrl = inlineImages[norm] ?: return@replace match.value
      val nextLength = currentLength + dataUrl.length - match.value.length
      if (nextLength > MAX_INLINED_HTML_CHARS && (shown.contains(dataUrl) || html.contains(dataUrl))) {
        return@replace match.value
      }
      if (nextLength > MAX_INLINED_HTML_CHARS) return@replace match.value
      shown.add(dataUrl)
      currentLength = nextLength
      dataUrl
    }
    return InlinedHtmlResult(replaced, shown)
  }

  private fun readPartBytes(part: Part, maxBytes: Int): ByteArray? {
    if (maxBytes <= 0) return null
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    return try {
      part.inputStream.use { stream ->
        while (true) {
          val read = stream.read(buf)
          if (read <= 0) break
          total += read
          if (total > maxBytes) return null
          out.write(buf, 0, read)
        }
      }
      out.toByteArray()
    } catch (_: Throwable) {
      null
    }
  }

  private fun encodeBase64(bytes: ByteArray): String {
    if (bytes.isEmpty()) return ""
    val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    val out = StringBuilder(((bytes.size + 2) / 3) * 4)
    var i = 0
    while (i < bytes.size) {
      val b0 = bytes[i].toInt() and 0xFF
      val has1 = i + 1 < bytes.size
      val has2 = i + 2 < bytes.size
      val b1 = if (has1) bytes[i + 1].toInt() and 0xFF else 0
      val b2 = if (has2) bytes[i + 2].toInt() and 0xFF else 0
      val triple = (b0 shl 16) or (b1 shl 8) or b2
      out.append(alphabet[(triple ushr 18) and 0x3F])
      out.append(alphabet[(triple ushr 12) and 0x3F])
      out.append(if (has1) alphabet[(triple ushr 6) and 0x3F] else '=')
      out.append(if (has2) alphabet[triple and 0x3F] else '=')
      i += 3
    }
    return out.toString()
  }
}

// SMTP commands and headers go out one byte per character, so a letter outside ASCII could arrive as a
// line break and start a command or header of its own
// What the receiving server says about the sender, and where its own lines end. A server puts them on top of what
// it was sent, so they are passed on in their order and judged by the shared rule (sender-verification.ts).
internal fun senderCheckHeaders(msg: Message): String {
  val lines = mutableListOf<String>()
  val headers = msg.getMatchingHeaders(arrayOf("Authentication-Results", "Received"))
  while (headers.hasMoreElements() && lines.size < 24) {
    val header = headers.nextElement()
    lines.add(
      if (header.name.equals("Received", ignoreCase = true)) "Received: x"
      // A longer one than any server writes is cut where the rule still sees that it is too long to read
      else "Authentication-Results: " + header.value.replace(Regex("[\\r\\n]+"), " ").take(8200)
    )
  }
  return lines.joinToString("\n")
}

private fun isPlainAscii(text: String, except: String): Boolean =
  text.isNotEmpty() && text.all { it in '!'..'~' && it !in except }

/** A recipient as it may be named to the server: one plain address in printable ASCII. */
internal fun plainRecipient(raw: String): InternetAddress {
  val address = raw.trim()
  val local = address.substringBeforeLast("@", "")
  val domain = address.substringAfterLast("@", "")
  require(isPlainAscii(local, "<>()[],;:@\"\\") && Regex("[A-Za-z0-9.-]+").matches(domain)) {
    "Not a single valid email address: ${address.take(80)}"
  }
  return InternetAddress(address)
}

/** The list of <id> values as it may be written into a header, or null when it is anything else. */
internal fun plainMessageIds(raw: String?): String? =
  raw?.trim()?.takeIf { list ->
    list.split(Regex(" +")).all { it.startsWith("<") && it.endsWith(">") && isPlainAscii(it.drop(1).dropLast(1), "<>") }
  }

// A text part is read as a stream in its own charset (UTF-8 when it names none or an unknown one)
// and reading stops at maxChars, so the download and the memory used stop there too, whatever size
// the sender made it. A part whose transfer encoding cannot be decoded keeps what was read before
// the error rather than costing the whole message.
internal fun readPartText(part: Part, maxChars: Int): String {
  val charset = runCatching {
    Charset.forName(MimeUtility.javaCharset(ContentType(part.contentType).getParameter("charset") ?: "UTF-8"))
  }.getOrDefault(Charsets.UTF_8)
  val out = StringBuilder()
  val buf = CharArray(4096)
  try {
    part.inputStream.reader(charset).use { reader ->
      while (out.length < maxChars) {
        val read = reader.read(buf, 0, minOf(buf.size, maxChars - out.length))
        if (read <= 0) break
        out.append(buf, 0, read)
      }
    }
  } catch (_: Exception) {
  }
  return out.toString()
}

// HTML from a received message becomes plain text in one forward pass over at most 150,000 chars.
// No search ever restarts behind the scan point, and a closing tag found missing once is never
// searched for again, so no body (a long run of '<', many unclosed <style> tags) can stall sync.
internal fun stripHtmlToText(html: String): String {
  val src = html.take(150_000)
  val out = StringBuilder(src.length)
  fun emit(ch: Char) {
    when (ch) {
      ' ', '\t' -> if (out.lastOrNull() != ' ') out.append(' ')
      '\n' -> if (out.length < 2 || out[out.length - 1] != '\n' || out[out.length - 2] != '\n') out.append('\n')
      else -> out.append(ch)
    }
  }
  val entities = listOf("&nbsp;" to ' ', "&amp;" to '&', "&lt;" to '<', "&gt;" to '>', "&quot;" to '"', "&#39;" to '\'')
  val blockEnds = setOf("p", "div", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6")
  val unclosed = mutableSetOf<String>()
  var noTagEnd = false
  var i = 0
  while (i < src.length) {
    val c = src[i]
    if (c == '&') {
      val entity = entities.firstOrNull { src.startsWith(it.first, i) }
      emit(entity?.second ?: c)
      i += entity?.first?.length ?: 1
      continue
    }
    val end = if (c != '<' || noTagEnd) -1 else src.indexOf('>', i + 1)
    if (c == '<' && end < 0) noTagEnd = true
    if (end <= i + 1) {
      emit(c)
      i++
      continue
    }
    val closing = src[i + 1] == '/'
    val nameStart = if (closing) i + 2 else i + 1
    var nameEnd = nameStart
    while (nameEnd < end && src[nameEnd].isLetterOrDigit()) nameEnd++
    val name = src.substring(nameStart, nameEnd).lowercase()
    i = end + 1
    if (!closing && (name == "style" || name == "script")) {
      val close = if (name in unclosed) -1 else src.indexOf("</$name", i, ignoreCase = true)
      if (close < 0) {
        unclosed += name
      } else {
        val closeEnd = src.indexOf('>', close)
        i = if (closeEnd < 0) src.length else closeEnd + 1
      }
    }
    emit(if (name == "br" || (closing && name in blockEnds)) '\n' else ' ')
  }
  return out.toString().trim()
}

/**
 * Sends the message. A connection that breaks with no answer leaves open whether it went out; the error then says
 * "may have been sent", by which the app knows never to send it again by itself. A refusal by the server is thrown as it is.
 */
internal fun handOver(transport: Transport, mime: MimeMessage) {
  try {
    transport.sendMessage(mime, mime.allRecipients)
  } catch (err: MessagingException) {
    // The code is -1 when the server hung up instead of answering
    if (err is SendFailedException && (err as? SMTPSendFailedException)?.returnCode != -1) throw err
    throw MessagingException("The connection broke before the mail server confirmed this message, so it may have been sent.", err)
  }
}
