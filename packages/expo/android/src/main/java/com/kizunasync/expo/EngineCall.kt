package com.kizunasync.expo

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import uniffi.kizunasync_ffi.KizunaSyncEngine

// Expo can resume inline on UniFFI's wake callback. Polling again on that stack deadlocks the engine.
internal suspend fun KizunaSyncEngine.callFromExpo(method: String, paramsJson: String): String =
  withContext(Dispatchers.IO) { callAsync(method, paramsJson) }
