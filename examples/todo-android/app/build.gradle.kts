plugins {
    id("com.android.application")
    kotlin("plugin.compose")
}

fun resolveKizunaSyncVersion(): String {
    providers.gradleProperty("kizunasyncVersion").orNull?.let { return it }
    val cargoToml = rootProject.file("../../Cargo.toml")
    if (cargoToml.isFile) {
        val afterHeader = cargoToml.readText().substringAfter("[workspace.package]", "")
        Regex("""version\s*=\s*"([^"]+)"""").find(afterHeader)?.let { return it.groupValues[1] }
    }
    throw GradleException("Unable to resolve the kizunasync version from Cargo.toml")
}

android {
    namespace = "com.kizunasync.todo"
    // compose-ui 1.13.1 refuses to build against anything below 37.1.
    compileSdk {
        version = release(37) {
            minorApiLevel = 1
        }
    }
    defaultConfig {
        applicationId = "com.kizunasync.todo"
        minSdk = 26
        // Target 37 puts local-network access behind a runtime permission, which cuts the app off from a Supabase stack on the LAN.
        targetSdk = 36
        versionCode = 1
        versionName = resolveKizunaSyncVersion()
        buildConfigField("boolean", "KSYNC_TODO_SMOKE", (providers.gradleProperty("ksyncTodoSmoke").orNull == "true").toString())
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildTypes {
        release {
            // R8 runs with the rules the library ships: an app adds none for it.
            isMinifyEnabled = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            // The debug key lets an emulator install the build. An app you publish needs its own.
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    sourceSets {
        named("main") {
            kotlin.directories += "../app-core/src/main/kotlin"
        }
    }
}

dependencies {
    implementation(project(":kizunasync-android"))
    implementation("androidx.activity:activity-compose:1.13.1")
    implementation("androidx.compose.ui:ui:1.13.1")
    implementation("androidx.compose.material:material-icons-core:1.7.8")
    implementation("androidx.compose.material3:material3:1.5.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.11.1")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.11.1")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.11.0")
    implementation("org.json:json:20260814")
}
