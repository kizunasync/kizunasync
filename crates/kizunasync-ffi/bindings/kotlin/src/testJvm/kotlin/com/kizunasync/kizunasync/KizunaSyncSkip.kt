package com.kizunasync.kizunasync

import org.junit.jupiter.api.Assumptions

/** Reports the running test as skipped, with [reason], unless [condition] holds. */
internal fun skipUnless(condition: Boolean, reason: String) {
    Assumptions.assumeTrue(condition, reason)
}
