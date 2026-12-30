pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
    plugins {
        id("com.android.library") version "9.5.3"
        kotlin("jvm") version "2.5.0"
        id("com.vanniktech.maven.publish") version "0.37.0"
    }
}

dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.PREFER_SETTINGS)
    repositories {
        google()
        // Maven Central answers 429 to CI runners for Robolectric's 165 MB native runtime. Google's mirror holds the same files.
        maven("https://maven-central.storage-download.googleapis.com/maven2/") {
            content { includeGroup("org.robolectric") }
        }
        mavenCentral()
    }
}

rootProject.name = "kizunasync-kotlin"

// The Android library needs an SDK. Host `gradle test` (the bindings job of ci.yml) stays
// JVM-only when ANDROID_HOME / ANDROID_SDK_ROOT are unset.
val androidSdk =
    providers.environmentVariable("ANDROID_HOME").orElse(
        providers.environmentVariable("ANDROID_SDK_ROOT"),
    )
if (androidSdk.isPresent) {
    include(":engine")
    include(":android")
}
