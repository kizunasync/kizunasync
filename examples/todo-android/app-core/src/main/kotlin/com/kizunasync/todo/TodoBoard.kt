package com.kizunasync.todo

import com.kizunasync.kizunasync.KizunaSyncClientConfig
import com.kizunasync.kizunasync.KizunaSyncRemoteConfig
import com.kizunasync.kizunasync.KizunaSyncTableConfig

object TodoBoard {
    const val TABLE = "todos"
    const val TITLE_MAX_LENGTH = 50

    /** Caps [title] at [TITLE_MAX_LENGTH] characters, matching the server's check constraint. */
    fun clampedTitle(title: String): String = if (title.length > TITLE_MAX_LENGTH) title.take(TITLE_MAX_LENGTH) else title

    data class BoardConfig(val config: KizunaSyncClientConfig, val localOnly: Boolean)

    /**
     * The packaged engine needs a remote even for local reads. The device-only
     * board never starts a scheduler and keeps its outbox in a separate file.
     */
    fun appConfig(
        clientId: String?,
        databasePath: String,
        supabaseUrl: String,
        publishableKey: String,
        accessToken: String,
    ): BoardConfig {
        val localOnly = supabaseUrl.isEmpty() && publishableKey.isEmpty() && accessToken.isEmpty()
        val config =
            clientConfig(
                clientId = clientId,
                databasePath = if (localOnly) "$databasePath.local" else databasePath,
                supabaseUrl = if (localOnly) "https://127.0.0.1:1" else supabaseUrl,
                publishableKey = if (localOnly) "pub-xxx" else publishableKey,
                accessToken = accessToken.ifEmpty { null },
            )
        return BoardConfig(config, localOnly)
    }

    /**
     * [clientId] is the device identity the server registers, so it is a uuid;
     * passing null mints one for this run.
     */
    fun clientConfig(
        clientId: String? = null,
        databasePath: String,
        supabaseUrl: String? = null,
        publishableKey: String? = null,
        accessToken: String? = null,
    ): KizunaSyncClientConfig {
        val remote =
            if (!supabaseUrl.isNullOrEmpty() && !publishableKey.isNullOrEmpty()) {
                KizunaSyncRemoteConfig(
                    url = supabaseUrl,
                    publishableKey = publishableKey,
                    accessToken = accessToken,
                )
            } else {
                null
            }
        return KizunaSyncClientConfig(
            clientId = clientId,
            tables = mapOf(TABLE to KizunaSyncTableConfig()),
            databasePath = databasePath,
            remote = remote,
        )
    }
}
