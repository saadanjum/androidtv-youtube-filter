package com.youtubemix.tv

import android.content.Context
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.Executors

class LocalPortalServer(
    private val context: Context,
    private val repository: FilterConfigRepository,
    private val preferredPort: Int = 8080
) {
    @Volatile
    private var running = false

    @Volatile
    var activePort: Int = preferredPort
        private set

    @Volatile
    private var serverSocket: ServerSocket? = null
    private val executor = Executors.newCachedThreadPool()

    fun isHealthy(): Boolean {
        val sock = serverSocket
        return running && sock != null && sock.isBound && !sock.isClosed
    }

    @Synchronized
    fun ensureStarted() {
        if (isHealthy()) return
        stop()
        start()
    }

    @Synchronized
    fun start() {
        if (isHealthy()) return
        // Clean up any previous half-closed socket before starting
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
        running = true

        executor.execute {
            // Self-healing loop: if Android TV standby/sleep or Activity recreation interrupts the socket,
            // automatically re-bind so the Parent Portal never stays dead.
            val candidatePorts = listOf(preferredPort, 8081, 8888)
            while (running) {
                var boundSocket: ServerSocket? = null
                for (candidate in candidatePorts) {
                    try {
                        val s = ServerSocket()
                        s.reuseAddress = true
                        s.bind(InetSocketAddress("0.0.0.0", candidate))
                        boundSocket = s
                        activePort = candidate
                        break
                    } catch (_: Exception) {
                    }
                }

                if (boundSocket == null) {
                    // Wait 1.5s (e.g. while previous Activity's onDestroy releases the port) and retry
                    try {
                        Thread.sleep(1500L)
                    } catch (_: InterruptedException) {
                        break
                    }
                    continue
                }

                serverSocket = boundSocket
                try {
                    while (running && !boundSocket.isClosed) {
                        val client = boundSocket.accept()
                        executor.execute {
                            try {
                                handleClient(client)
                            } catch (_: Throwable) {
                            }
                        }
                    }
                } catch (_: Throwable) {
                    // Socket closed or interrupted by standby/network reset
                } finally {
                    try {
                        boundSocket.close()
                    } catch (_: Exception) {
                    }
                    if (serverSocket === boundSocket) {
                        serverSocket = null
                    }
                }

                if (running) {
                    try {
                        Thread.sleep(1000L)
                    } catch (_: InterruptedException) {
                        break
                    }
                }
            }
        }
    }

    @Synchronized
    fun stop() {
        running = false
        try {
            serverSocket?.close()
        } catch (_: Exception) {
        }
        serverSocket = null
    }

    private fun handleClient(client: Socket) {
        client.use { sock ->
            sock.soTimeout = 5000
            val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.UTF_8))
            val out = sock.getOutputStream()

            val requestLine = reader.readLine() ?: return
            val parts = requestLine.split(" ")
            if (parts.size < 2) return
            val method = parts[0].uppercase(Locale.ROOT)
            val path = parts[1].substringBefore("?")

            val headers = mutableMapOf<String, String>()
            var contentLength = 0
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                val colonIdx = line.indexOf(':')
                if (colonIdx > 0) {
                    val key = line.substring(0, colonIdx).trim().lowercase(Locale.ROOT)
                    val value = line.substring(colonIdx + 1).trim()
                    headers[key] = value
                    if (key == "content-length") {
                        contentLength = value.toIntOrNull() ?: 0
                    }
                }
            }

            val bodyChars = CharArray(contentLength)
            var totalRead = 0
            while (totalRead < contentLength) {
                val read = reader.read(bodyChars, totalRead, contentLength - totalRead)
                if (read == -1) break
                totalRead += read
            }
            val bodyString = String(bodyChars, 0, totalRead)

            // Serve portal.html on GET /
            if (method == "GET" && (path == "/" || path == "/index.html")) {
                val html = context.assets.open("portal.html").bufferedReader().use { it.readText() }
                sendResponse(out, 200, "text/html; charset=utf-8", html)
                return
            }

            // All /api/* endpoints require valid X-Parent-Pin header
            if (path.startsWith("/api/")) {
                val providedPin = headers["x-parent-pin"] ?: ""
                if (providedPin != repository.parentPin) {
                    val err = JSONObject().put("error", "Invalid PIN").toString()
                    sendResponse(out, 401, "application/json; charset=utf-8", err)
                    return
                }

                when {
                    method == "GET" && path == "/api/status" -> {
                        val json = repository.toPortalStatusJson().toString()
                        sendResponse(out, 200, "application/json; charset=utf-8", json)
                    }

                    method == "POST" && path == "/api/list" -> {
                        val payload = JSONObject(bodyString)
                        val action = payload.optString("action")
                        val listName = payload.optString("list")
                        val value = payload.optString("value")

                        if (action == "add") {
                            when (listName) {
                                "titleKeywords" -> repository.addTitleKeyword(value)
                                "transcriptPhrases" -> repository.addTranscriptPhrase(value)
                                "blockedChannels" -> repository.addBlockedChannel(value)
                            }
                        } else if (action == "remove") {
                            when (listName) {
                                "titleKeywords" -> repository.removeTitleKeyword(value)
                                "transcriptPhrases" -> repository.removeTranscriptPhrase(value)
                                "blockedChannels" -> repository.removeBlockedChannel(value)
                            }
                        }
                        val ok = JSONObject().put("ok", true).toString()
                        sendResponse(out, 200, "application/json; charset=utf-8", ok)
                    }

                    method == "POST" && path == "/api/settings" -> {
                        val payload = JSONObject(bodyString)
                        if (payload.has("hideShorts")) {
                            repository.hideShorts = payload.getBoolean("hideShorts")
                        }
                        if (payload.has("blockCensoredCaptions")) {
                            repository.blockCensoredCaptions = payload.getBoolean("blockCensoredCaptions")
                        }
                        if (payload.has("timerEnabled")) {
                            repository.timerEnabled = payload.getBoolean("timerEnabled")
                        }
                        if (payload.has("newPin")) {
                            repository.parentPin = payload.getString("newPin")
                        }
                        if (payload.has("appMode")) {
                            repository.appMode = payload.getString("appMode")
                        }
                        val ok = JSONObject().put("ok", true).toString()
                        sendResponse(out, 200, "application/json; charset=utf-8", ok)
                    }

                    method == "POST" && path == "/api/timer" -> {
                        val payload = JSONObject(bodyString)
                        when (payload.optString("action")) {
                            "set_limit" -> {
                                val mins = payload.optInt("minutes", 60)
                                repository.timerLimitMinutes = mins
                            }
                            "grant" -> {
                                val mins = payload.optInt("minutes", 15)
                                repository.grantBonusMinutes(mins)
                            }
                            "unlock_today" -> {
                                repository.unlockedForToday = true
                            }
                            "lock_now" -> {
                                repository.unlockedForToday = false
                                repository.remainingSeconds = 0L
                                repository.timerEnabled = true
                            }
                        }
                        val ok = JSONObject().put("ok", true).toString()
                        sendResponse(out, 200, "application/json; charset=utf-8", ok)
                    }

                    else -> {
                        sendResponse(out, 404, "application/json", "{\"error\":\"Not found\"}")
                    }
                }
                return
            }

            sendResponse(out, 404, "text/plain", "Not Found")
        }
    }

    private fun sendResponse(out: OutputStream, statusCode: Int, contentType: String, body: String) {
        val statusText = when (statusCode) {
            200 -> "OK"
            401 -> "Unauthorized"
            404 -> "Not Found"
            else -> "Error"
        }
        val bytes = body.toByteArray(StandardCharsets.UTF_8)
        val header = buildString {
            append("HTTP/1.1 $statusCode $statusText\r\n")
            append("Content-Type: $contentType\r\n")
            append("Content-Length: ${bytes.size}\r\n")
            append("Cache-Control: no-store\r\n")
            append("Connection: close\r\n\r\n")
        }
        out.write(header.toByteArray(StandardCharsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    companion object {
        @Volatile
        private var instance: LocalPortalServer? = null

        @Synchronized
        fun getOrStart(
            context: Context,
            repository: FilterConfigRepository,
            preferredPort: Int = 8080
        ): LocalPortalServer {
            val existing = instance
            if (existing != null) {
                existing.ensureStarted()
                return existing
            }
            val created = LocalPortalServer(context.applicationContext, repository, preferredPort)
            created.start()
            instance = created
            return created
        }
    }
}
