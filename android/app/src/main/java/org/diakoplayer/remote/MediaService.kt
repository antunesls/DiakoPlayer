package org.diakoplayer.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.IBinder
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Notificação de mídia (tela de bloqueio) do controle.
 *
 * Não toca áudio no celular: mostra a música que está no PC e manda os comandos
 * (anterior / tocar-pausar / próxima / baixar aos poucos) para a interface web.
 * Roda como serviço em primeiro plano para o Android não matar a conexão com o PC
 * quando a tela apaga no meio do culto.
 */
class MediaService : Service() {

    private var session: MediaSession? = null
    private var state = JSONObject()
    private var art: Bitmap? = null
    private var artUrl = ""
    private var loadingArt = false
    private var started = false
    private var lastKey = ""

    override fun onCreate() {
        super.onCreate()
        createChannel()
        session = MediaSession(this, "DiakoPlayer").apply {
            setCallback(object : MediaSession.Callback() {
                override fun onPlay() = send("playpause")
                override fun onPause() = send("playpause")
                override fun onSkipToNext() = send("next")
                override fun onSkipToPrevious() = send("prev")
            })
            isActive = true
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (val action = intent?.action) {
            ACTION_STATE -> {
                val json = intent.getStringExtra("state")
                if (json != null) state = runCatching { JSONObject(json) }.getOrElse { JSONObject() }
                if (!started) {
                    startInForeground()
                    started = true
                }
                refresh()
            }
            ACTION_STOP -> {
                stopSelf()
            }
            else -> if (action != null && action.startsWith(ACTION_CMD)) send(action.removePrefix(ACTION_CMD))
        }
        return START_NOT_STICKY
    }

    private fun startInForeground() {
        val n = build()
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIF_ID, n, android.content.pm.ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        } else {
            startForeground(NOTIF_ID, n)
        }
    }

    private fun refresh() {
        if (!started) return
        val key = listOf(
            state.optString("title"), state.optString("artist"),
            state.optBoolean("playing"), state.optString("art"),
            state.optBoolean("stopAfter"), state.optBoolean("fadeActive"),
        ).joinToString("|")
        if (key == lastKey) return
        lastKey = key
        updateSession()
        loadArt(state.optString("art"))
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(NOTIF_ID, build())
    }

    private fun updateSession() {
        val s = session ?: return
        val playing = state.optBoolean("playing")
        s.setMetadata(
            MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, state.optString("title", "DiakoPlayer"))
                .putString(MediaMetadata.METADATA_KEY_ARTIST, state.optString("artist"))
                .putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art)
                .build(),
        )
        s.setPlaybackState(
            PlaybackState.Builder()
                .setActions(
                    PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
                        PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_SKIP_TO_NEXT or
                        PlaybackState.ACTION_SKIP_TO_PREVIOUS,
                )
                .setState(
                    if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
                    PlaybackState.PLAYBACK_POSITION_UNKNOWN,
                    1f,
                )
                .build(),
        )
    }

    private fun build(): Notification {
        val playing = state.optBoolean("playing")
        val title = state.optString("title", "DiakoPlayer")
        val artist = state.optString("artist").ifBlank {
            if (state.optBoolean("connected")) "Conectado ao PC" else "Sem conexão"
        }
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, CHANNEL) else Notification.Builder(this)
        builder
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(artist)
            .setContentIntent(openApp())
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOnlyAlertOnce(true)
            .setOngoing(playing)
            .addAction(action(android.R.drawable.ic_media_previous, "Anterior", "prev", 1))
            .addAction(
                action(
                    if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                    if (playing) "Pausar" else "Tocar",
                    "playpause",
                    2,
                ),
            )
            .addAction(action(android.R.drawable.ic_media_next, "Próxima", "next", 3))
            .addAction(action(android.R.drawable.ic_lock_silent_mode, "Baixar aos poucos", "fade", 4))
        if (state.optBoolean("stopAfter")) {
            builder.setSubText("Pausa no fim da faixa armada")
        }
        art?.let { builder.setLargeIcon(it) }
        val style = Notification.MediaStyle().setShowActionsInCompactView(0, 1, 2)
        session?.sessionToken?.let { style.setMediaSession(it) }
        builder.setStyle(style)
        return builder.build()
    }

    private fun action(icon: Int, title: String, cmd: String, code: Int): Notification.Action {
        val intent = Intent(this, MediaService::class.java).setAction(ACTION_CMD + cmd)
        val pi = PendingIntent.getService(
            this,
            code,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return Notification.Action.Builder(icon, title, pi).build()
    }

    private fun openApp(): PendingIntent {
        val intent = Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return PendingIntent.getActivity(
            this,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** Baixa a capa (https) fora da thread principal, sem travar a notificação. */
    private fun loadArt(url: String) {
        if (url.isBlank() || url == artUrl || loadingArt) return
        artUrl = url
        art = null
        loadingArt = true
        Thread {
            var bitmap: Bitmap? = null
            try {
                val conn = URL(url).openConnection() as HttpURLConnection
                conn.connectTimeout = 5000
                conn.readTimeout = 5000
                conn.instanceFollowRedirects = true
                bitmap = conn.inputStream.use { BitmapFactory.decodeStream(it) }
            } catch (_: Exception) {
            } finally {
                loadingArt = false
            }
            if (bitmap != null) {
                art = bitmap
                lastKey = ""
                if (started) {
                    runCatching {
                        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                            .notify(NOTIF_ID, build())
                    }
                }
            }
        }.start()
    }

    private fun send(cmd: String) {
        onCommand?.invoke(cmd)
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL) != null) return
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Controle do player", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Música tocando no PC e controles rápidos"
                setShowBadge(false)
            },
        )
    }

    override fun onDestroy() {
        session?.isActive = false
        session?.release()
        session = null
        started = false
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        var onCommand: ((String) -> Unit)? = null

        private const val CHANNEL = "diakoplayer_player"
        private const val NOTIF_ID = 4242
        private const val ACTION_STATE = "org.diakoplayer.STATE"
        private const val ACTION_STOP = "org.diakoplayer.STOP"
        private const val ACTION_CMD = "org.diakoplayer.CMD."

        fun start(context: Context, stateJson: String) {
            val i = Intent(context, MediaService::class.java)
                .setAction(ACTION_STATE)
                .putExtra("state", stateJson)
            if (Build.VERSION.SDK_INT >= 26) context.startForegroundService(i) else context.startService(i)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, MediaService::class.java))
        }
    }
}
