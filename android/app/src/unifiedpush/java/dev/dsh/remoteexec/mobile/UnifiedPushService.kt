package dev.dsh.remoteexec.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage
import java.util.UUID

/** Persists the endpoint and displays an inert local reminder for a valid encrypted delivery ping. */
class UnifiedPushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet ?: run {
            MobileApi.removePushRegistration(applicationContext)
            return
        }
        MobileApi.registerPushRegistration(applicationContext, endpoint.url, keys.pubKey, keys.auth, instance)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        val reminder = runCatching {
            val json = org.json.JSONObject(String(message.content, Charsets.UTF_8))
            val category = json.optString("category")
            val deliveryId = json.optString("deliveryId")
            if (category != "delivery" || !runCatching { UUID.fromString(deliveryId) }.isSuccess) null
            else deliveryId
        }.getOrNull() ?: return
        showReminder(applicationContext, reminder)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        SecureConfig.savePushStatus(applicationContext, "failed:$reason")
        Thread { MobileApi.removePushRegistration(applicationContext) }.start()
    }

    override fun onUnregistered(instance: String) {
        SecureConfig.savePushStatus(applicationContext, "unregistered")
        Thread { MobileApi.removePushRegistration(applicationContext) }.start()
    }

    private fun showReminder(context: Context, deliveryId: String) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(NotificationChannel(
                "delivery-reminders", "交付提醒", NotificationManager.IMPORTANCE_DEFAULT,
            ))
        }
        if (Build.VERSION.SDK_INT >= 24 && !manager.areNotificationsEnabled()) return
        val intent = Intent(context, MainActivity::class.java)
            .setData(android.net.Uri.parse("dshremoteexec://deliveries/$deliveryId"))
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pendingIntent = PendingIntent.getActivity(
            context, deliveryId.hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0,
        )
        @Suppress("DEPRECATION")
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(context, "delivery-reminders")
            else Notification.Builder(context)
        val notification: Notification = builder.setSmallIcon(android.R.drawable.stat_notify_more)
            .setContentTitle("有新的交付任务")
            .setContentText("打开应用查看待处理交付")
            .setContentIntent(pendingIntent).setAutoCancel(true).build()
        manager.notify(deliveryId.hashCode(), notification)
    }
}

/** Selects the user's UnifiedPush distributor and manages one DSH reminder registration. */
object MobilePush {
    const val INSTANCE = "dsh-mobile-delivery"

    fun register(context: Context, onResult: (Boolean) -> Unit) {
        if (BuildConfig.UNIFIEDPUSH_VAPID_PUBLIC_KEY.isBlank()) {
            onResult(false)
            return
        }
        if (context !is android.app.Activity) {
            onResult(false)
            return
        }
        UnifiedPush.tryUseCurrentOrDefaultDistributor(context) { selected ->
            if (!selected) {
                onResult(false)
                return@tryUseCurrentOrDefaultDistributor
            }
            try {
                SecureConfig.savePushStatus(context, "registering")
                UnifiedPush.register(
                    context.applicationContext,
                    INSTANCE,
                    "DSH Remote Exec delivery reminders",
                    BuildConfig.UNIFIEDPUSH_VAPID_PUBLIC_KEY,
                )
                onResult(true)
            } catch (_: Exception) {
                SecureConfig.savePushStatus(context, "registration-failed")
                onResult(false)
            }
        }
    }

    fun unregister(context: Context) {
        UnifiedPush.unregister(context.applicationContext, INSTANCE)
        MobileApi.removePushRegistration(context.applicationContext)
        SecureConfig.savePushStatus(context, "disabled")
    }
}
