package com.kizunasync.kizunasync

import org.junit.Assume

/** Reports the running test as skipped, with [reason], unless [condition] holds. */
internal fun skipUnless(condition: Boolean, reason: String) {
    Assume.assumeTrue(reason, condition)
}
