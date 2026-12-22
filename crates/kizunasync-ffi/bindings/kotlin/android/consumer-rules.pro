-keep class uniffi.kizunasync_ffi.** { *; }
-keep class com.kizunasync.kizunasync.** { *; }

# JNA's native library finds these classes and their members by name.
-keep class com.sun.jna.** { *; }

# com.sun.jna.Native names AWT types that Android does not have.
-dontwarn java.awt.*
