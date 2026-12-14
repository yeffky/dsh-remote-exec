package dev.dsh.remoteexec.mobile

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale

/** Authenticated foreground API for this explicitly paired mobile device. */
object MobileApi {
    data class Delivery(val id: String, val name: String, val mediaType: String, val size: Long, val sha256: String, val state: String)
    data class Received(val delivery: Delivery, val fileName: String)

    fun registerPushRegistration(context: Context, endpoint: String, p256dh: String, auth: String, instance: String) {
        Thread {
            try {
                val body = JSONObject().put("endpoint", endpoint)
                    .put("keys", JSONObject().put("p256dh", p256dh).put("auth", auth))
                    .put("instance", instance).toString().toByteArray()
                request(context, "PUT", "/api/v1/devices/push-registration", body)
                SecureConfig.savePushStatus(context, "registered")
            } catch (_: Exception) {
                SecureConfig.savePushStatus(context, "registration-failed")
            }
        }.start()
    }

    fun removePushRegistration(context: Context) {
        try { request(context, "DELETE", "/api/v1/devices/push-registration") } catch (_: Exception) { }
    }

    fun list(context: Context): List<Delivery> {
        val response = request(context, "GET", "/api/v1/deliveries")
        val array = JSONObject(String(response, Charsets.UTF_8)).getJSONArray("deliveries")
        return (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            val artifact = item.getJSONObject("artifact")
            Delivery(item.getString("id"), artifact.getString("displayName"), artifact.getString("mediaType"),
                artifact.getLong("byteLength"), artifact.getString("sha256"), item.getString("state"))
        }
    }

    fun claimAndDownload(context: Context, id: String): Received {
        val claimed = JSONObject(String(request(context, "POST", "/api/v1/deliveries/$id/claim", "{}".toByteArray()), Charsets.UTF_8))
        val deliveryObject = claimed.getJSONObject("delivery")
        val artifact = deliveryObject.getJSONObject("artifact")
        val delivery = Delivery(id, artifact.getString("displayName"), artifact.getString("mediaType"),
            artifact.getLong("byteLength"), artifact.getString("sha256"), deliveryObject.getString("state"))
        val safeExtension = delivery.name.substringAfterLast('.', "bin").take(12).filter { it.isLetterOrDigit() }.ifEmpty { "bin" }
        val fileName = "$id.$safeExtension"
        val directory = context.getDir("artifacts", Context.MODE_PRIVATE)
        val destination = java.io.File(directory, fileName)
        val temporary = File(directory, "$id.download")
        try {
            download(context, "/api/v1/artifacts/$id", claimed.getString("downloadGrant"), delivery, temporary)
            if (!temporary.renameTo(destination)) throw IllegalStateException("无法保存已验证的文件")
        } catch (error: Exception) {
            temporary.delete()
            if (error.message == "artifact-integrity-check-failed") {
                postState(context, id, "failed", "artifact-integrity-check-failed")
                throw IllegalStateException("文件完整性校验失败，文件未保存或打开")
            }
            throw error
        }
        postState(context, id, "downloaded", null)
        return Received(delivery, fileName)
    }

    fun postState(context: Context, id: String, state: String, result: String?) {
        val body = JSONObject().put("state", state).apply { if (result != null) put("result", result) }.toString().toByteArray()
        request(context, "POST", "/api/v1/deliveries/$id/state", body)
    }

    private fun request(context: Context, method: String, path: String, body: ByteArray? = null, grant: String? = null): ByteArray {
        val endpoint = SecureConfig.read(context, "endpoint") ?: throw IllegalStateException("请先配对设备")
        val token = SecureConfig.read(context, "token") ?: throw IllegalStateException("设备凭据不可用，请重新配对")
        val url = apiUrl(endpoint, path)
        val connection = (url.openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            requestMethod = method
            connectTimeout = 10_000
            readTimeout = 30_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("Accept", "application/json")
            grant?.let { setRequestProperty("X-DSH-Artifact-Grant", it) }
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            if (status !in 200..299) throw IllegalStateException("云端请求失败（HTTP $status）：${String(bytes, Charsets.UTF_8).take(160)}")
            return bytes
        } finally { connection.disconnect() }
    }

    private fun download(context: Context, path: String, grant: String, delivery: Delivery, destination: File) {
        val endpoint = SecureConfig.read(context, "endpoint") ?: throw IllegalStateException("请先配对设备")
        val token = SecureConfig.read(context, "token") ?: throw IllegalStateException("设备凭据不可用，请重新配对")
        val url = apiUrl(endpoint, path)
        val connection = (url.openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = false
            requestMethod = "GET"
            connectTimeout = 10_000
            readTimeout = 30_000
            setRequestProperty("Authorization", "Bearer $token")
            setRequestProperty("X-DSH-Artifact-Grant", grant)
        }
        try {
            if (connection.responseCode !in 200..299) throw IllegalStateException("文件下载失败（HTTP ${connection.responseCode}），请重新领取或检查云端任务")
            val responseType = connection.getHeaderField("Content-Type")?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT)
            if (responseType != null && responseType != delivery.mediaType.lowercase(Locale.ROOT)) {
                throw IllegalStateException("artifact-integrity-check-failed")
            }
            val advertisedLength = connection.getHeaderField("Content-Length")?.toLongOrNull()
            if (advertisedLength != null && advertisedLength != delivery.size) throw IllegalStateException("artifact-integrity-check-failed")
            val digest = MessageDigest.getInstance("SHA-256")
            var total = 0L
            connection.inputStream.use { input -> FileOutputStream(destination).use { output ->
                val buffer = ByteArray(64 * 1024)
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    if (total > delivery.size) throw IllegalStateException("artifact-integrity-check-failed")
                    digest.update(buffer, 0, count)
                    output.write(buffer, 0, count)
                }
            } }
            val actual = digest.digest().joinToString("") { "%02x".format(it) }
            if (total != delivery.size || !actual.equals(delivery.sha256, ignoreCase = true)) {
                throw IllegalStateException("artifact-integrity-check-failed")
            }
        } finally { connection.disconnect() }
    }

    private fun apiUrl(endpoint: String, path: String): URL {
        require(path.startsWith("/api/v1/") && !path.contains("..")) { "云端 API 路径无效" }
        val base = URL(endpoint)
        require((base.protocol == "https" || base.host in listOf("localhost", "127.0.0.1", "10.0.2.2"))
            && base.userInfo == null && base.query == null && base.ref == null) { "云端地址必须使用 HTTPS，且不能包含账号、查询参数或片段" }
        return URL(endpoint.trimEnd('/') + path)
    }
}
