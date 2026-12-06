package dev.dsh.remoteexec.mobile

import android.content.Context

/** No-push implementation used only to build and exercise the foreground inbox locally. */
object MobilePush {
    fun register(context: Context, onResult: (Boolean) -> Unit) = onResult(false)
    fun unregister(context: Context) = Unit
}
