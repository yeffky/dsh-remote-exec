package dev.dsh.remoteexec.mobile

import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Foreground device pairing and delivery inbox. No background task execution is exposed. */
class MainActivity : Activity() {
    private lateinit var content: LinearLayout
    private var deliveryList: LinearLayout? = null
    private var refreshGeneration = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        createNotificationChannel()
        showHome()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (!handleDeepLink(intent.data)) refreshInbox()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != 2001) return
        if (grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) {
            MobilePush.register(this) { available -> runOnUiThread {
                status(if (available) "已向 UnifiedPush 分发器请求注册。" else "通知权限已授予，但注册未完成；请检查 ntfy 分发器和 VAPID 配置。")
            } }
        } else {
            status("通知权限未开启；待办仍可在应用内刷新。")
        }
    }

    private fun showHome() {
        content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 24, 24, 24) }
        val scroll = ScrollView(this).apply { addView(content) }
        setContentView(scroll)
        val title = TextView(this).apply { text = "DSH 执行设备"; textSize = 24f }
        content.addView(title)
        if (SecureConfig.read(this, "token") == null) showPairingForm() else {
            val endpoint = SecureConfig.read(this, "endpoint") ?: ""
            val deviceId = SecureConfig.read(this, "deviceId") ?: ""
            content.addView(TextView(this).apply { text = "已配对：$deviceId\n$endpoint"; textSize = 14f })
            content.addView(Button(this).apply { text = "刷新待处理任务"; setOnClickListener { refreshInbox() } })
            content.addView(Button(this).apply {
                text = "启用 / 刷新后台提醒"
                setOnClickListener {
                    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 2001)
                        return@setOnClickListener
                    }
                    MobilePush.register(this@MainActivity) { available -> runOnUiThread {
                        status(if (available) "已向 UnifiedPush 分发器请求注册。" else "未能启动注册；请检查 ntfy F-Droid 版、网络和 VAPID 公钥配置。")
                    } }
                }
            })
            SecureConfig.read(this, "pushStatus")?.let { state ->
                content.addView(TextView(this).apply { text = "后台提醒：$state"; textSize = 13f })
            }
            content.addView(Button(this).apply {
                text = "解除配对"
                setOnClickListener { AlertDialog.Builder(this@MainActivity).setMessage("仅从本机移除设备凭据并取消提醒注册。若要撤销云端设备访问，请管理员在 Hub 配置中禁用该设备。")
                    .setNegativeButton("取消", null).setPositiveButton("解除") { _, _ ->
                        setBusy(true)
                        runAsync {
                            MobilePush.unregister(this@MainActivity)
                            runOnUiThread {
                                SecureConfig.clear(this@MainActivity)
                                showHome()
                            }
                        }
                    }.show() }
            })
            content.addView(TextView(this).apply {
                text = notificationGuidance()
                textSize = 13f
                setOnClickListener { openNotificationSettings() }
            })
            deliveryList = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
            content.addView(deliveryList)
            refreshInbox()
        }
    }

    private fun showPairingForm() {
        val endpoint = EditText(this).apply { hint = "云端 HTTPS 地址，例如 https://host"; setSingleLine() }
        val deviceId = EditText(this).apply { hint = "管理员配置的手机设备 ID"; setSingleLine() }
        val token = EditText(this).apply { hint = "手机设备专属令牌"; setSingleLine(); inputType = 129 }
        content.addView(TextView(this).apply { text = "使用管理员为此手机生成的专属设备凭据配对。凭据由 Android Keystore 加密保存。" })
        content.addView(endpoint, matchWidth())
        content.addView(deviceId, matchWidth())
        content.addView(token, matchWidth())
        content.addView(Button(this).apply {
            text = "验证并配对"
            setOnClickListener {
                val base = endpoint.text.toString().trim().trimEnd('/')
                val id = deviceId.text.toString().trim()
                val secret = token.text.toString()
                if (base.isBlank() || id.isBlank() || secret.length < 32) { status("请填写有效地址、设备 ID 和至少 32 位令牌"); return@setOnClickListener }
                setBusy(true)
                runAsync {
                    try {
                        SecureConfig.save(this@MainActivity, base, id, secret)
                        MobileApi.list(this@MainActivity)
                        runOnUiThread { showHome() }
                    } catch (error: Exception) {
                        SecureConfig.clear(this@MainActivity)
                        runOnUiThread { setBusy(false); status(error.message ?: "配对验证失败") }
                    }
                }
            }
        })
    }

    private fun refreshInbox() {
        if (SecureConfig.read(this, "token") == null) return
        val generation = ++refreshGeneration
        setBusy(true)
        runAsync {
            try {
                val deliveries = MobileApi.list(this)
                runOnUiThread {
                    if (generation != refreshGeneration) return@runOnUiThread
                    setBusy(false)
                    deliveryList?.removeAllViews()
                    deliveries.forEach { delivery -> addDelivery(delivery) }
                    if (deliveries.isEmpty()) status("目前没有待处理交付")
                }
            } catch (error: Exception) { runOnUiThread { setBusy(false); status(error.message ?: "刷新失败") } }
        }
    }

    private fun addDelivery(delivery: MobileApi.Delivery) {
        val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, 20, 0, 12) }
        card.addView(TextView(this).apply {
            text = "${delivery.name}\n${delivery.mediaType} · ${delivery.size} bytes\n状态：${delivery.state}"
            textSize = 16f
        })
        if (delivery.state == "pending" || delivery.state == "claimed") {
            card.addView(Button(this).apply {
                text = if (delivery.state == "pending") "领取并下载" else "继续下载"
                setOnClickListener { receive(delivery.id) }
            })
        } else if (delivery.state == "downloaded") {
            card.addView(Button(this).apply { text = "确认打开或安装"; setOnClickListener { openVerified(delivery) } })
        }
        (deliveryList ?: content).addView(card)
    }

    private fun receive(id: String) {
        setBusy(true)
        runAsync {
            try {
                val received = MobileApi.claimAndDownload(this, id)
                runOnUiThread {
                    setBusy(false)
                    val button = Button(this).apply { text = "文件已校验，确认处理"; setOnClickListener { openVerified(received.delivery, received.fileName) } }
                    (deliveryList ?: content).addView(button)
                }
            } catch (error: Exception) { runOnUiThread { setBusy(false); status(error.message ?: "下载失败") } }
        }
    }

    private fun openVerified(delivery: MobileApi.Delivery, name: String? = null) {
        val fileName = name ?: FileIndex.find(this, delivery.id) ?: return status("本地文件不存在，请重新领取")
        AlertDialog.Builder(this).setTitle("确认处理文件")
            .setMessage("${delivery.name}\n${if (delivery.mediaType == "application/vnd.android.package-archive") "将打开系统安装器，安装仍需你在系统界面确认。" else "将打开文件选择的外部应用。"}")
            .setNegativeButton("稍后") { _, _ ->
                runAsync { runCatching { MobileApi.postState(this, delivery.id, "downloaded", "user-deferred") } }
                status("文件已安全保留；你可以稍后从待办列表继续处理。")
            }
            .setPositiveButton("继续") { _, _ ->
                val uri = Uri.parse("content://$packageName.artifacts/$fileName")
                val mime = delivery.mediaType
                val intent = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                try {
                    if (mime == "application/vnd.android.package-archive" && Build.VERSION.SDK_INT >= 26
                        && !packageManager.canRequestPackageInstalls()) {
                        startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                    } else startActivity(intent)
                    runAsync { try { MobileApi.postState(this, delivery.id, "completed", "user-confirmed-open") } catch (_: Exception) { } }
                } catch (error: Exception) { status(error.message ?: "没有可处理该文件的应用") }
            }.show()
    }

    private fun handleDeepLink(uri: Uri?): Boolean {
        if (uri?.scheme != "dshremoteexec" || uri.host != "deliveries") return false
        refreshInbox()
        return true
    }

    private fun notificationGuidance(): String {
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        val disabled = Build.VERSION.SDK_INT >= 24 && !manager.areNotificationsEnabled()
            || Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel("delivery-reminders")?.importance == NotificationManager.IMPORTANCE_NONE
        return if (disabled) "提醒通知当前已关闭。点击此处打开系统通知设置，并检查小米系统的自启动设置；待办仍可在应用内刷新。"
        else "提醒通知受系统及小米设置控制。点击此处检查通知权限，并检查自启动设置；待办仍可在应用内刷新。"
    }

    private fun openNotificationSettings() {
        val intent = if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))
        }
        runCatching { startActivity(intent) }.onFailure { status("请在小米系统的应用管理中检查通知与自启动设置") }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(NotificationChannel("delivery-reminders", "交付提醒", NotificationManager.IMPORTANCE_DEFAULT))
    }

    private fun status(message: String) {
        val view = (content.findViewWithTag<TextView>("status") ?: TextView(this).apply { tag = "status"; textSize = 14f }).also { it.text = message }
        if (view.parent == null) content.addView(view)
    }

    private fun setBusy(busy: Boolean) {
        if (::content.isInitialized) setEnabledRecursively(content, !busy)
    }

    private fun setEnabledRecursively(view: android.view.View, enabled: Boolean) {
        view.isEnabled = enabled
        if (view is ViewGroup) for (index in 0 until view.childCount) setEnabledRecursively(view.getChildAt(index), enabled)
    }
    private fun runAsync(block: () -> Unit) { Thread(block).start() }
    private fun matchWidth() = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
}

private object FileIndex {
    fun find(context: Activity, deliveryId: String): String? {
        val dir = context.getDir("artifacts", android.content.Context.MODE_PRIVATE)
        return dir.listFiles()?.firstOrNull { it.name.startsWith("$deliveryId.") }?.name
    }
}
