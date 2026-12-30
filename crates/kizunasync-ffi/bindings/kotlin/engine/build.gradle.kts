import com.vanniktech.maven.publish.AndroidSingleVariantLibrary
import com.vanniktech.maven.publish.JavadocJar
import com.vanniktech.maven.publish.SourcesJar

plugins {
    id("com.android.library")
    id("com.vanniktech.maven.publish")
}

android {
    namespace = "com.kizunasync.kizunasync.engine"
    compileSdk = 37
    // The NDK that builds the engine also strips it.
    ndkVersion = "30.0.16248370"
    // This module has no Kotlin sources, and the built-in Kotlin support would add the stdlib to its POM.
    enableKotlin = false
    // cargo-ndk also copies Turso's standalone SDKs. The engine already links their Rust code.
    packaging.jniLibs.excludes += setOf("**/libturso_sdk_kit*.so", "**/libturso_sync_sdk_kit*.so")
    defaultConfig {
        // The API level cargo-ndk links the library against; the manifest merge rejects a floor above the consumer's minSdk.
        minSdk = 21
        // Without this, AGP 9 makes every consumer compile against this module's own compileSdk. The AAR holds only native code.
        aarMetadata {
            minCompileSdk = 1
        }
    }
}

mavenPublishing {
    coordinates("com.kizunasync", "kizunasync-engine", project.version.toString())
    configure(
        AndroidSingleVariantLibrary(
            javadocJar = JavadocJar.Javadoc(),
            sourcesJar = SourcesJar.Sources(),
            variant = "release",
        ),
    )
    pom {
        name.set("Kizuna Sync engine for Android")
        description.set("The Kizuna Sync Rust engine as libkizunasync_ffi.so for arm64-v8a, armeabi-v7a, and x86_64, shared by the Kotlin app client and the React Native module.")
    }
}
