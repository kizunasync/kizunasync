import com.vanniktech.maven.publish.AndroidSingleVariantLibrary
import com.vanniktech.maven.publish.JavadocJar
import com.vanniktech.maven.publish.SourcesJar
import org.jetbrains.kotlin.gradle.dsl.KotlinVersion

plugins {
    id("com.android.library")
    id("com.vanniktech.maven.publish")
}

android {
    namespace = "com.kizunasync.kizunasync"
    compileSdk = 37
    defaultConfig {
        minSdk = 26
        // Without this, AGP 9 makes every consumer compile against this module's own compileSdk. lifecycle-process already needs 34.
        aarMetadata {
            minCompileSdk = 34
        }
        consumerProguardFiles("consumer-rules.pro")
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    sourceSets {
        named("main") {
            // The module's own src/main/kotlin is a default source directory. It holds KizunaSyncConnectivityPathMonitor, which needs android.net.
            kotlin.directories += "../Generated"
            kotlin.directories += "../src/main/kotlin"
        }
        // The host suite, compiled again for a device, with the shared scenarios and protocol files packaged as resources.
        named("androidTest") {
            kotlin.directories += "../src/test/kotlin"
            kotlin.directories += "../src/testFixtures/kotlin"
            kotlin.directories += "../src/testGenerated/kotlin"
            resources.directories += "../../../../kizunasync-scenarios"
            resources.directories += "../../../../../packages/protocol/spec"
            resources.directories += "../../../../../packages/protocol/vectors"
        }
    }
    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            // Robolectric reflects into the JDK, which has to open these packages from JDK 17 on.
            all { test ->
                listOf(
                    "java.base/java.lang", "java.base/java.util", "java.base/java.io", "java.base/java.net", "java.base/java.security",
                    "java.base/java.text", "java.base/jdk.internal.access", "java.desktop/java.awt.font", "jdk.compiler/com.sun.tools.javac.api",
                ).forEach { test.jvmArgs("--add-opens=$it=ALL-UNNAMED") }
            }
        }
    }
}

kotlin {
    compilerOptions {
        // Kotlin 2.2 is the oldest consumer compiler guaranteed to read this AAR, and the one React Native 0.88 ships.
        languageVersion.set(KotlinVersion.KOTLIN_2_2)
        apiVersion.set(KotlinVersion.KOTLIN_2_2)
    }
}

dependencies {
    api(project(":engine"))
    // The Kotlin plugin would otherwise publish its own stdlib version, whose metadata a Kotlin 2.2 consumer cannot read.
    implementation("org.jetbrains.kotlin:kotlin-stdlib:2.2.21")
    implementation("net.java.dev.jna:jna:5.19.1@aar")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.11.0")
    implementation("org.json:json:20260814")
    // KizunaSyncProcessForegroundSource observes the process lifecycle, which lives
    // in this artifact rather than in the runtime the platform ships.
    implementation("androidx.lifecycle:lifecycle-process:2.11.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.robolectric:robolectric:4.18.1")
    testImplementation("androidx.test:core:1.7.0")
    testImplementation("androidx.lifecycle:lifecycle-runtime-testing:2.11.1")
    // The device run of the host suite: its assertions, its coroutine test scope and the instrumentation runner.
    androidTestImplementation("org.jetbrains.kotlin:kotlin-test-junit:2.5.0")
    androidTestImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.11.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
}

mavenPublishing {
    coordinates("com.kizunasync", "kizunasync", project.version.toString())
    configure(
        AndroidSingleVariantLibrary(
            javadocJar = JavadocJar.Javadoc(),
            sourcesJar = SourcesJar.Sources(),
            variant = "release",
        ),
    )
    pom {
        name.set("Kizuna Sync for Kotlin")
        description.set("Typed Kotlin app client over the Kizuna Sync Rust engine: offline reads and writes on local SQLite with sync through your Supabase project.")
    }
}
